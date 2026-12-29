// Cross-tenant isolation suite (Workers runtime, D1 + HTTP /mcp).
//
// Two companies: org A (the admin's personal workspace, shared-tier) and org B
// (an enterprise-tier organization). The suite acts as company A and tries to
// reach company B through the tools, resources and prompts that do not need a
// live Neon connection here. Every attempt must fail or stay scoped to A.
// The Neon-backed attempts (guessed order IDs, a WHERE-less query) live in
// tenancy-neon.test.ts (Node, real branch) because the Workers sandbox cannot
// open pg sockets.
import { applyD1Migrations } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vite-plus/test";
import migrationSql from "../../migrations/0001_better_auth.sql?raw";
import tenantsSql from "../../migrations/0002_tenants.sql?raw";
import { tenantKey, type TenantContext } from "../../src/tenant.ts";

const BASE_URL = env.BETTER_AUTH_URL.replace(/\/+$/, "");

type JsonRpcResponse = {
	jsonrpc: "2.0";
	id: number;
	result?: Record<string, unknown>;
	error?: { code: number; message: string };
};

function toBase64Url(bytes: Uint8Array): string {
	let binary = "";
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

function decodeJwtPayload(token: string): Record<string, unknown> {
	const parts = token.split(".");
	if (parts.length !== 3 || !parts[1]) throw new Error("Expected a 3-part JWT");
	const json = Buffer.from(parts[1].replaceAll("-", "+").replaceAll("_", "/"), "base64").toString("utf8");
	return JSON.parse(json) as Record<string, unknown>;
}

async function mintOAuthAccessToken(
	name: string,
	email: string,
	organizationId?: string,
): Promise<{ accessToken: string; userId: string; orgId: string }> {
	const redirectUri = "https://client.example/callback";
	const regRes = await exports.default.fetch(`${BASE_URL}/api/auth/oauth2/register`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			client_name: "Vitest MCP Client",
			redirect_uris: [redirectUri],
			token_endpoint_auth_method: "none",
		}),
	});
	expect(regRes.status).toBe(201);
	const regBody = (await regRes.json()) as { client_id: string };

	const signUpRes = await exports.default.fetch(`${BASE_URL}/api/auth/sign-up/email`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ name, email, password: "correct-horse-battery-staple" }),
	});
	expect(signUpRes.status).toBe(200);
	const signUpBody = (await signUpRes.json()) as { user: { id: string } };
	const cookie = (signUpRes.headers.get("set-cookie") ?? "")
		.split(",")
		.map((part) => part.split(";")[0]?.trim())
		.filter(Boolean)
		.join("; ");

	if (organizationId) {
		await env.AUTH_DB.prepare(
			'INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)',
		)
			.bind(crypto.randomUUID(), organizationId, signUpBody.user.id, "member", new Date().toISOString())
			.run();
		const setActiveRes = await exports.default.fetch(`${BASE_URL}/api/auth/organization/set-active`, {
			method: "POST",
			headers: { "Content-Type": "application/json", Origin: BASE_URL, Cookie: cookie },
			body: JSON.stringify({ organizationId }),
		});
		expect(setActiveRes.status).toBe(200);
	}

	const codeVerifier = toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
	const challengeDigest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(codeVerifier));
	const codeChallenge = toBase64Url(new Uint8Array(challengeDigest));

	const authorizeUrl = new URL(`${BASE_URL}/api/auth/oauth2/authorize`);
	authorizeUrl.searchParams.set("response_type", "code");
	authorizeUrl.searchParams.set("client_id", regBody.client_id);
	authorizeUrl.searchParams.set("redirect_uri", redirectUri);
	authorizeUrl.searchParams.set("scope", "openid profile email offline_access mcp:tools");
	authorizeUrl.searchParams.set("code_challenge", codeChallenge);
	authorizeUrl.searchParams.set("code_challenge_method", "S256");
	authorizeUrl.searchParams.set("resource", `${BASE_URL}/mcp`);

	const authorizeRes = await exports.default.fetch(authorizeUrl.toString(), {
		headers: { Cookie: cookie },
		redirect: "manual",
	});
	expect(authorizeRes.status).toBe(302);
	const consentLocation = new URL(authorizeRes.headers.get("location") ?? "", BASE_URL);
	expect(consentLocation.pathname).toBe("/consent");

	const consentRes = await exports.default.fetch(`${BASE_URL}/api/auth/oauth2/consent`, {
		method: "POST",
		headers: { "Content-Type": "application/json", Origin: BASE_URL, Cookie: cookie },
		body: JSON.stringify({ accept: true, oauth_query: consentLocation.search.slice(1) }),
	});
	expect(consentRes.status).toBe(200);
	const consentBody = (await consentRes.json()) as { url: string };
	const code = new URL(consentBody.url).searchParams.get("code");
	expect(code).toBeTruthy();

	const tokenRes = await exports.default.fetch(`${BASE_URL}/api/auth/oauth2/token`, {
		method: "POST",
		headers: { "Content-Type": "application/x-www-form-urlencoded" },
		body: new URLSearchParams({
			grant_type: "authorization_code",
			code: code!,
			redirect_uri: redirectUri,
			client_id: regBody.client_id,
			code_verifier: codeVerifier,
			resource: `${BASE_URL}/mcp`,
		}).toString(),
	});
	expect(tokenRes.status).toBe(200);
	const tokens = (await tokenRes.json()) as { access_token: string };
	const claims = decodeJwtPayload(tokens.access_token);
	return { accessToken: tokens.access_token, userId: String(claims.sub), orgId: String(claims.org_id) };
}

async function callMcp(
	method: string,
	params: Record<string, unknown> = {},
	id = 1,
	token: string,
): Promise<{ status: number; body: JsonRpcResponse }> {
	const response = await exports.default.fetch(`${BASE_URL}/mcp`, {
		method: "POST",
		headers: {
			Host: new URL(BASE_URL).host,
			"Content-Type": "application/json",
			Accept: "application/json, text/event-stream",
			Authorization: `Bearer ${token}`,
		},
		body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
	});
	const contentType = response.headers.get("content-type") ?? "";
	let body: JsonRpcResponse;
	if (contentType.includes("application/json")) {
		body = (await response.json()) as JsonRpcResponse;
	} else {
		const text = await response.text();
		const dataLine = text.split(/\r?\n/).find((l) => l.startsWith("data: "));
		body = dataLine ? (JSON.parse(dataLine.slice("data: ".length)) as JsonRpcResponse) : { jsonrpc: "2.0", id, error: { code: -32000, message: text } };
	}
	return { status: response.status, body };
}

function isError(rpc: JsonRpcResponse): boolean {
	return rpc.error !== undefined || (rpc.result as { isError?: boolean } | undefined)?.isError === true;
}

function textOf(body: JsonRpcResponse): string {
	const fromResult = (body.result?.content as Array<{ text: string }> | undefined)?.[0]?.text;
	if (fromResult) return fromResult;
	return body.error?.message ?? "";
}

let adminA: { accessToken: string; userId: string; orgId: string };
let memberA: { accessToken: string; userId: string; orgId: string };
let memberB: { accessToken: string; userId: string; orgId: string };
let orgBId: string;

describe("cross-tenant isolation (Workers, D1/HTTP)", () => {
	beforeAll(async () => {
		// Apply the D1 auth migrations. 0001 is split on ";" (the proven pattern);
		// 0002 is passed as a single query because its header comment contains a
		// semicolon that a naive split would break on.
		const queries = migrationSql.split(";").map((s) => s.trim()).filter(Boolean);
		await applyD1Migrations(env.AUTH_DB, [{ name: "0001_better_auth.sql", queries }]);
		await applyD1Migrations(env.AUTH_DB, [{ name: "0002_tenants.sql", queries: [tenantsSql.trim()] }]);

		// Org A: adminA's personal workspace (admin). Minted with no orgId so the
		// sign-up hook makes them admin of their personal org.
		adminA = await mintOAuthAccessToken(
			"Admin A",
			`admin-a-${crypto.randomUUID().slice(0, 8)}@stockroom.example`,
		);
		const orgAId = adminA.orgId;

		// Org B: a separate enterprise organization, inserted directly.
		orgBId = `tenant-b-${crypto.randomUUID().slice(0, 8)}`;
		await env.AUTH_DB.prepare(
			'INSERT INTO "organization" ("id", "name", "slug", "createdAt") VALUES (?, ?, ?, ?)',
		)
			.bind(orgBId, "Enterprise Co B", `enterprise-b-${crypto.randomUUID().slice(0, 8)}`, new Date().toISOString())
			.run();
		memberB = await mintOAuthAccessToken(
			"Admin B",
			`admin-b-${crypto.randomUUID().slice(0, 8)}@stockroom.example`,
			orgBId,
		);
		// Promote B's admin to admin so list_company_members works for B.
		await env.AUTH_DB.prepare('UPDATE "member" SET "role" = ? WHERE "organizationId" = ? AND "userId" = ?')
			.bind("admin", orgBId, memberB.userId)
			.run();
		memberA = await mintOAuthAccessToken(
			"Member A",
			`member-a-${crypto.randomUUID().slice(0, 8)}@stockroom.example`,
			orgAId,
		);

		// Record the two-tier model in the tenants table (shared A, enterprise B).
		for (const [orgId, tier, binding] of [
			[orgAId, "shared", "SHARED_HYPERDRIVE"],
			[orgBId, "enterprise", "ENTERPRISE_HYPERDRIVE"],
		] as const) {
			await env.AUTH_DB.prepare(
				'INSERT INTO "tenants" ("org_id", "tier", "database_binding") VALUES (?, ?, ?) ON CONFLICT (org_id) DO NOTHING',
			)
				.bind(orgId, tier, binding)
				.run();
		}
	}, 90_000);

	it("records the two companies as shared (A) and enterprise (B) tenants", async () => {
		const rows = await env.AUTH_DB.prepare('SELECT "org_id", "tier", "database_binding" FROM "tenants"').all<{
			org_id: string;
			tier: string;
			database_binding: string;
		}>();
		const byId = new Map((rows.results ?? []).map((r) => [r.org_id, r]));
		expect(byId.get(adminA.orgId)?.tier).toBe("shared");
		expect(byId.get(orgBId)?.tier).toBe("enterprise");
	});

	it("list_my_companies as a company-B user shows B only, never A", async () => {
		const rpc = await callMcp("tools/call", { name: "list_my_companies", arguments: {} }, 1, memberB.accessToken);
		expect(rpc.status).toBe(200);
		expect(isError(rpc.body)).toBe(false);
		const out = rpc.body.result?.structuredContent as { companyId: string; companies: Array<{ organizationId: string }>; count: number };
		expect(out.companyId).toBe(orgBId);
		// The B user must never see company A's id in their company list. (Their
		// sign-up also created a personal org, which is fine and not A.)
		expect(out.companies.some((c) => c.organizationId === adminA.orgId)).toBe(false);
		expect(out.companies.some((c) => c.organizationId === orgBId)).toBe(true);
	});

	it("a company-A admin cannot remove a company-B member (no org_id; operates on A only)", async () => {
		// memberB is a member/admin of B, not of A. remove_member operates on the
		// token's org (A); a B user is not a member of A, so it is refused (404).
		const rpc = await callMcp("tools/call", { name: "remove_member", arguments: { userId: memberB.userId } }, 2, adminA.accessToken);
		expect(isError(rpc.body)).toBe(true);
		expect(textOf(rpc.body)).toMatch(/404|not a member/i);
	});

	it("invite_member acts on the caller's company (A), never on B", async () => {
		const rpc = await callMcp("tools/call", { name: "invite_member", arguments: { email: "new@example.com" } }, 3, adminA.accessToken);
		expect(isError(rpc.body)).toBe(false);
		const out = rpc.body.result?.structuredContent as { companyId: string; invitationId: string };
		expect(out.companyId).toBe(adminA.orgId);
		expect(out.companyId).not.toBe(orgBId);
		const stored = await env.AUTH_DB.prepare('SELECT "organizationId" FROM "invitation" WHERE "id" = ?')
			.bind(out.invitationId)
			.first<{ organizationId: string }>();
		expect(stored?.organizationId).toBe(adminA.orgId);
	});

	it("a removed member loses access on their next call (HTTP 403)", async () => {
		const victim = await mintOAuthAccessToken(
			"Victim A",
			`victim-a-${crypto.randomUUID().slice(0, 8)}@stockroom.example`,
			adminA.orgId,
		);
		const removed = await callMcp("tools/call", { name: "remove_member", arguments: { userId: victim.userId } }, 4, adminA.accessToken);
		expect(isError(removed.body)).toBe(false);
		const after = await callMcp("tools/call", { name: "list_company_members", arguments: {} }, 5, victim.accessToken);
		expect(after.status).toBe(403);
	});

	it("there is no switch-company tool: a token speaks for one org and tools act on it", async () => {
		const tools = await callMcp("tools/list", {}, 6, memberB.accessToken);
		const names = ((tools.body.result?.tools as Array<{ name: string }>) ?? []).map((t) => t.name);
		expect(names).not.toContain("switch_company");
		// list_company_members as memberB (admin of B) shows B's members, not A's.
		const members = await callMcp("tools/call", { name: "list_company_members", arguments: {} }, 7, memberB.accessToken);
		expect(isError(members.body)).toBe(false);
		const out = members.body.result?.structuredContent as { companyId: string; members: Array<{ userId: string }> };
		expect(out.companyId).toBe(orgBId);
		expect(out.members.some((m) => m.userId === memberB.userId)).toBe(true);
		expect(out.members.some((m) => m.userId === memberA.userId)).toBe(false);
	});

	it("KV keys are tenant-scoped: company A and company B never share a key", () => {
		const ctxA: TenantContext = { orgId: "org_a", userId: "u1", role: "admin", tier: "shared", databaseBinding: "SHARED_HYPERDRIVE" };
		const ctxB: TenantContext = { orgId: "org_b", userId: "u2", role: "admin", tier: "enterprise", databaseBinding: "ENTERPRISE_HYPERDRIVE" };
		const mock = (t: TenantContext) => ({ authInfo: { extra: { tenant: t } } }) as never;
		expect(tenantKey(mock(ctxA), "settings")).toBe("org:org_a:settings");
		expect(tenantKey(mock(ctxB), "settings")).toBe("org:org_b:settings");
		expect(tenantKey(mock(ctxA), "settings")).not.toBe(tenantKey(mock(ctxB), "settings"));
	});

	it("exposes no resources or prompts (no note/resource URI leak) and guesses are refused", async () => {
		const resources = await callMcp("resources/list", {}, 8, memberA.accessToken);
		expect(((resources.body.result?.resources as unknown[]) ?? []).length).toBe(0);
		const templates = await callMcp("resources/templates/list", {}, 9, memberA.accessToken);
		expect(((templates.body.result?.resourceTemplates as unknown[]) ?? []).length).toBe(0);
		const prompts = await callMcp("prompts/list", {}, 10, memberA.accessToken);
		expect(((prompts.body.result?.prompts as unknown[]) ?? []).length).toBe(0);
		// A guessed note/resource URI is refused (no such resource).
		const guessed = await callMcp("resources/read", { uri: "ui://note/123" }, 11, memberA.accessToken);
		expect(isError(guessed.body) || guessed.status !== 200).toBe(true);
	});

	it("no tool input schema accepts org_id or user_id (no targeting by ID)", async () => {
		const tools = await callMcp("tools/list", {}, 12, memberA.accessToken);
		const list = (tools.body.result?.tools as Array<{ name: string; inputSchema?: { properties?: Record<string, unknown> } }>) ?? [];
		for (const tool of list) {
			const props = tool.inputSchema?.properties ?? {};
			expect(Object.keys(props)).not.toContain("org_id");
			expect(Object.keys(props)).not.toContain("user_id");
			expect(Object.keys(props)).not.toContain("organizationId");
		}
	});
});