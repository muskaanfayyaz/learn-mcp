import { applyD1Migrations } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { beforeAll, expect, it } from "vite-plus/test";
import migrationSql from "../migrations/0001_better_auth.sql?raw";
import { resolveRequestIdentity } from "../src/identity.ts";

const BASE_URL = env.BETTER_AUTH_URL.replace(/\/+$/, "");

type JsonRpcResponse = {
	jsonrpc: "2.0";
	id: number;
	result?: Record<string, unknown>;
	error?: { code: number; message: string };
};

type ToolDefinition = {
	name: string;
	description?: string;
	inputSchema?: { properties?: Record<string, { enum?: string[] }> };
	annotations?: {
		readOnlyHint?: boolean;
		destructiveHint?: boolean;
		idempotentHint?: boolean;
		openWorldHint?: boolean;
	};
};

let accessToken = "";
let primaryUserId = "";
let primaryOrgId = "";

function toBase64Url(bytes: Uint8Array): string {
	let binary = "";
	for (const byte of bytes) {
		binary += String.fromCharCode(byte);
	}
	return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

function decodeJwtPayload(token: string): Record<string, unknown> {
	const parts = token.split(".");
	if (parts.length !== 3 || !parts[1]) {
		throw new Error("Expected a 3-part JWT access token");
	}
	const padded = parts[1].replaceAll("-", "+").replaceAll("_", "/");
	const json = Buffer.from(padded, "base64").toString("utf8");
	return JSON.parse(json) as Record<string, unknown>;
}

async function mintOAuthAccessToken(
	name: string,
	email: string,
	organizationId?: string,
	requestedScopes = "openid profile email offline_access mcp:tools",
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
		body: JSON.stringify({
			name,
			email,
			password: "correct-horse-battery-staple",
		}),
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
			.bind(
				crypto.randomUUID(),
				organizationId,
				signUpBody.user.id,
				"member",
				new Date().toISOString(),
			)
			.run();

		const setActiveRes = await exports.default.fetch(
			`${BASE_URL}/api/auth/organization/set-active`,
			{
				method: "POST",
				headers: {
					"Content-Type": "application/json",
					Origin: BASE_URL,
					Cookie: cookie,
				},
				body: JSON.stringify({ organizationId }),
			},
		);
		expect(setActiveRes.status).toBe(200);
	}

	const codeVerifier = toBase64Url(crypto.getRandomValues(new Uint8Array(32)));
	const challengeDigest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(codeVerifier),
	);
	const codeChallenge = toBase64Url(new Uint8Array(challengeDigest));

	const authorizeUrl = new URL(`${BASE_URL}/api/auth/oauth2/authorize`);
	authorizeUrl.searchParams.set("response_type", "code");
	authorizeUrl.searchParams.set("client_id", regBody.client_id);
	authorizeUrl.searchParams.set("redirect_uri", redirectUri);
	authorizeUrl.searchParams.set("scope", requestedScopes);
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
		headers: {
			"Content-Type": "application/json",
			Origin: BASE_URL,
			Cookie: cookie,
		},
		body: JSON.stringify({
			accept: true,
			oauth_query: consentLocation.search.slice(1),
		}),
	});
	expect(consentRes.status).toBe(200);
	const consentBody = (await consentRes.json()) as { url: string };
	const code = new URL(consentBody.url).searchParams.get("code");
	expect(code).toBeTruthy();

	const tokenBody = new URLSearchParams({
		grant_type: "authorization_code",
		code: code!,
		redirect_uri: redirectUri,
		client_id: regBody.client_id,
		code_verifier: codeVerifier,
		resource: `${BASE_URL}/mcp`,
	});
	const tokenRes = await exports.default.fetch(`${BASE_URL}/api/auth/oauth2/token`, {
		method: "POST",
		headers: { "Content-Type": "application/x-www-form-urlencoded" },
		body: tokenBody.toString(),
	});
	expect(tokenRes.status).toBe(200);
	const tokens = (await tokenRes.json()) as { access_token: string };
	const claims = decodeJwtPayload(tokens.access_token);

	return {
		accessToken: tokens.access_token,
		userId: String(claims.sub),
		orgId: String(claims.org_id),
	};
}

beforeAll(async () => {
	const queries = migrationSql
		.split(";")
		.map((statement) => statement.trim())
		.filter(Boolean);
	await applyD1Migrations(env.AUTH_DB, [{ name: "0001_better_auth.sql", queries }]);

	const minted = await mintOAuthAccessToken(
		"Primary User",
		`primary-${crypto.randomUUID().slice(0, 8)}@stockroom.example`,
	);
	accessToken = minted.accessToken;
	primaryUserId = minted.userId;
	primaryOrgId = minted.orgId;
});

async function callMcp(
	method: string,
	params: Record<string, unknown> = {},
	id = 1,
	token = accessToken,
): Promise<JsonRpcResponse> {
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
	if (response.status !== 200) {
		throw new Error(`Expected 200 from /mcp, got ${response.status}: ${await response.text()}`);
	}

	const contentType = response.headers.get("content-type") ?? "";
	if (contentType.includes("application/json")) {
		return (await response.json()) as JsonRpcResponse;
	}

	// Streamable HTTP may reply as text/event-stream with `data: <json>` lines.
	const body = await response.text();
	const dataLine = body.split(/\r?\n/).find((line) => line.startsWith("data: "));
	if (!dataLine) {
		throw new Error(`Expected JSON or SSE data line in /mcp response, got: ${body}`);
	}
	return JSON.parse(dataLine.slice("data: ".length)) as JsonRpcResponse;
}

it("returns 404 outside /mcp", async () => {
	const response = await exports.default.fetch(`${BASE_URL}/`);
	expect(response.status).toBe(404);
});

it("rejects unauthenticated and invalid-token /mcp requests with 401 and discovery metadata", async () => {
	const missingTokenRes = await exports.default.fetch(`${BASE_URL}/mcp`, {
		method: "POST",
		headers: {
			Host: new URL(BASE_URL).host,
			"Content-Type": "application/json",
			Accept: "application/json, text/event-stream",
		},
		body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
	});
	expect(missingTokenRes.status).toBe(401);
	expect(missingTokenRes.headers.get("access-control-allow-origin")).toBe("*");
	const challenge = missingTokenRes.headers.get("www-authenticate") ?? "";
	expect(challenge).toContain("Bearer");
	expect(challenge).toContain(`${BASE_URL}/.well-known/oauth-protected-resource/mcp`);
	expect(missingTokenRes.headers.get("access-control-expose-headers")).toContain(
		"WWW-Authenticate",
	);

	const badTokenRes = await exports.default.fetch(`${BASE_URL}/mcp`, {
		method: "POST",
		headers: {
			Host: new URL(BASE_URL).host,
			"Content-Type": "application/json",
			Accept: "application/json, text/event-stream",
			Authorization: "Bearer not-a-valid-jwt",
		},
		body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
	});
	expect(badTokenRes.status).toBe(401);
	expect(badTokenRes.headers.get("www-authenticate")).toContain('error="invalid_token"');
});

it("rejects a valid token that lacks the mcp:tools scope", async () => {
	const token = await mintOAuthAccessToken(
		"Read Only Client",
		`no-tools-${crypto.randomUUID().slice(0, 8)}@stockroom.example`,
		undefined,
		"openid profile email offline_access",
	);
	const claims = decodeJwtPayload(token.accessToken);
	const tokenScopes = typeof claims.scope === "string" ? claims.scope.split(/\s+/) : [];
	expect(tokenScopes).not.toContain("mcp:tools");

	const response = await exports.default.fetch(`${BASE_URL}/mcp`, {
		method: "POST",
		headers: {
			Host: new URL(BASE_URL).host,
			"Content-Type": "application/json",
			Accept: "application/json, text/event-stream",
			Authorization: `Bearer ${token.accessToken}`,
		},
		body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
	});

	expect(response.status).toBe(403);
	const challenge = response.headers.get("www-authenticate") ?? "";
	expect(challenge).toContain("insufficient_scope");
	expect(challenge).toContain("mcp:tools");
});

it("resolves userId and orgId from verified token and checks live role/membership in D1 per request", async () => {
	const claims = decodeJwtPayload(accessToken);
	const initial = await resolveRequestIdentity(env, claims);
	expect(initial).toEqual({
		ok: true,
		identity: {
			userId: primaryUserId,
			orgId: primaryOrgId,
			role: "admin",
		},
	});

	// Demote the user in D1 without re-minting the token: the next request must see "member".
	await env.AUTH_DB.prepare(
		'UPDATE "member" SET "role" = ? WHERE "organizationId" = ? AND "userId" = ?',
	)
		.bind("member", primaryOrgId, primaryUserId)
		.run();
	const demoted = await resolveRequestIdentity(env, claims);
	expect(demoted).toEqual({
		ok: true,
		identity: {
			userId: primaryUserId,
			orgId: primaryOrgId,
			role: "member",
		},
	});

	// Remove the user from D1: /mcp must return 403 immediately even with an unexpired token.
	await env.AUTH_DB.prepare('DELETE FROM "member" WHERE "organizationId" = ? AND "userId" = ?')
		.bind(primaryOrgId, primaryUserId)
		.run();
	const removedRes = await exports.default.fetch(`${BASE_URL}/mcp`, {
		method: "POST",
		headers: {
			Host: new URL(BASE_URL).host,
			"Content-Type": "application/json",
			Accept: "application/json, text/event-stream",
			Authorization: `Bearer ${accessToken}`,
		},
		body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} }),
	});
	expect(removedRes.status).toBe(403);
	const removedBody = (await removedRes.json()) as { error?: string };
	expect(removedBody.error).toBe("forbidden");

	// Restore admin membership for subsequent tests.
	await env.AUTH_DB.prepare(
		'INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)',
	)
		.bind(crypto.randomUUID(), primaryOrgId, primaryUserId, "admin", new Date().toISOString())
		.run();
});

it("lists the fifteen tools with correct annotations", async () => {
	const rpc = await callMcp("tools/list");
	const tools = rpc.result?.tools as ToolDefinition[];
	expect(tools.map((t) => t.name).sort()).toEqual([
		"add_policy_document",
		"answer_business_question",
		"compare_designs",
		"create_order",
		"describe_schema",
		"find_products",
		"get_company_settings",
		"get_sales_summary",
		"invite_member",
		"list_company_members",
		"list_my_companies",
		"list_orders",
		"remove_member",
		"search_sales_policy",
		"update_company_settings",
	]);

	const byName = new Map(tools.map((t) => [t.name, t]));
	for (const name of [
		"describe_schema",
		"answer_business_question",
		"compare_designs",
		"get_sales_summary",
		"list_orders",
		"list_company_members",
		"list_my_companies",
		"get_company_settings",
		"search_sales_policy",
		"find_products",
	]) {
		expect(byName.get(name)?.annotations?.readOnlyHint).toBe(true);
		expect(byName.get(name)?.annotations?.destructiveHint).toBe(false);
		expect(byName.get(name)?.description).toBeTruthy();
	}
	expect(byName.get("create_order")?.annotations?.readOnlyHint).toBe(false);
	expect(byName.get("create_order")?.annotations?.destructiveHint).toBe(true);
	expect(byName.get("create_order")?.annotations?.idempotentHint).toBe(false);
	// Admin-only mutations are not read-only and not idempotent.
	for (const name of ["update_company_settings", "invite_member", "remove_member"]) {
		expect(byName.get(name)?.annotations?.readOnlyHint).toBe(false);
		expect(byName.get(name)?.annotations?.idempotentHint).toBe(false);
	}
	expect(byName.get("remove_member")?.annotations?.destructiveHint).toBe(true);
});

it("rejects an unknown describe_schema scope before touching Neon", async () => {
	const rpc = await callMcp("tools/call", {
		name: "describe_schema",
		arguments: { scope: "everything" },
	});
	const isError = rpc.error !== undefined || (rpc.result as { isError?: boolean })?.isError === true;
	expect(isError).toBe(true);
});

it("allows admins to call list_company_members and blocks members with a 403-style error", async () => {
	// Admin call succeeds and lists the company's members.
	const adminRpc = await callMcp("tools/call", {
		name: "list_company_members",
		arguments: {},
	});
	const adminResult = adminRpc.result as {
		isError?: boolean;
		structuredContent: {
			companyId: string;
			members: Array<{ userId: string; role: string }>;
			count: number;
		};
	};
	expect(adminResult.isError).toBeUndefined();
	expect(adminResult.structuredContent.companyId).toBe(primaryOrgId);
	expect(adminResult.structuredContent.count).toBeGreaterThanOrEqual(1);
	expect(
		adminResult.structuredContent.members.some(
			(m) => m.userId === primaryUserId && m.role === "admin",
		),
	).toBe(true);

	// Demote caller to "member" in D1: next call must be refused with a 403-style error.
	await env.AUTH_DB.prepare(
		'UPDATE "member" SET "role" = ? WHERE "organizationId" = ? AND "userId" = ?',
	)
		.bind("member", primaryOrgId, primaryUserId)
		.run();

	const memberRpc = await callMcp("tools/call", {
		name: "list_company_members",
		arguments: {},
	});
	const memberResult = memberRpc.result as {
		isError?: boolean;
		content: Array<{ type: string; text: string }>;
	};
	expect(memberResult.isError).toBe(true);
	expect(memberResult.content[0]?.text).toContain("403");
	expect(memberResult.content[0]?.text).toContain("admin");

	// Restore admin role for subsequent tests.
	await env.AUTH_DB.prepare(
		'UPDATE "member" SET "role" = ? WHERE "organizationId" = ? AND "userId" = ?',
	)
		.bind("admin", primaryOrgId, primaryUserId)
		.run();
});

it("list_my_companies shows every company the user belongs to and never changes the active one", async () => {
	const rpc = await callMcp("tools/call", { name: "list_my_companies", arguments: {} });
	const result = rpc.result as { isError?: boolean; structuredContent: unknown };
	expect(result.isError).toBeUndefined();
	const output = result.structuredContent as { companyId: string; companies: Array<{ organizationId: string; role: string }>; count: number };
	expect(output.companyId).toBe(primaryOrgId);
	expect(output.count).toBeGreaterThanOrEqual(1);
	expect(output.companies.some((c) => c.organizationId === primaryOrgId)).toBe(true);
});

it("update_company_settings is 403 for a non-admin member (checked before Neon)", async () => {
	// Mint a second user as a plain member of the primary company.
	const member = await mintOAuthAccessToken(
		"Settings Member",
		`settings-member-${crypto.randomUUID().slice(0, 8)}@stockroom.example`,
		primaryOrgId,
	);
	const rpc = await callMcp("tools/call", { name: "update_company_settings", arguments: { currency: "EUR" } }, 99, member.accessToken);
	const result = rpc.result as { isError?: boolean; content: Array<{ text: string }> };
	expect(result.isError).toBe(true);
	expect(result.content[0]?.text).toContain("403");
	expect(result.content[0]?.text).toContain("admin");
});

it("invite_member is 403 for a member and creates a pending invitation for an admin", async () => {
	const member = await mintOAuthAccessToken(
		"Invite Member",
		`invite-member-${crypto.randomUUID().slice(0, 8)}@stockroom.example`,
		primaryOrgId,
	);

	// Member cannot invite.
	const denied = await callMcp("tools/call", { name: "invite_member", arguments: { email: "new@example.com" } }, 100, member.accessToken);
	const deniedResult = denied.result as { isError?: boolean; content: Array<{ text: string }> };
	expect(deniedResult.isError).toBe(true);
	expect(deniedResult.content[0]?.text).toContain("403");

	// Admin can invite; the invitation is written to D1 with no email sent.
	const inviteRpc = await callMcp("tools/call", { name: "invite_member", arguments: { email: "new.staff@stockroom.example", role: "member" } }, 101);
	const inviteResult = inviteRpc.result as { isError?: boolean; structuredContent: { invitationId: string; status: string; email: string } };
	expect(inviteResult.isError).toBeUndefined();
	expect(inviteResult.structuredContent.status).toBe("pending");
	expect(inviteResult.structuredContent.email).toBe("new.staff@stockroom.example");
	const stored = await env.AUTH_DB.prepare(
		'SELECT "status", "email" FROM "invitation" WHERE "id" = ?',
	)
		.bind(inviteResult.structuredContent.invitationId)
		.first<{ status: string; email: string }>();
	expect(stored?.status).toBe("pending");
	expect(stored?.email).toBe("new.staff@stockroom.example");
});

it("remove_member removes an admin-chosen member and they lose access on their next call", async () => {
	const victim = await mintOAuthAccessToken(
		"Remove Me",
		`remove-me-${crypto.randomUUID().slice(0, 8)}@stockroom.example`,
		primaryOrgId,
	);
	// Member cannot remove.
	const denied = await callMcp("tools/call", { name: "remove_member", arguments: { userId: victim.userId } }, 200, victim.accessToken);
	// (victim is a member; use a member caller, not the victim, for the 403 check)
	const memberCaller = await mintOAuthAccessToken(
		"Remove Caller",
		`remove-caller-${crypto.randomUUID().slice(0, 8)}@stockroom.example`,
		primaryOrgId,
	);
	const deniedByMember = await callMcp("tools/call", { name: "remove_member", arguments: { userId: victim.userId } }, 201, memberCaller.accessToken);
	const deniedResult = deniedByMember.result as { isError?: boolean; content: Array<{ text: string }> };
	expect(deniedResult.isError).toBe(true);
	expect(deniedResult.content[0]?.text).toContain("403");

	// Admin removes the victim.
	const removeRpc = await callMcp("tools/call", { name: "remove_member", arguments: { userId: victim.userId } }, 202);
	const removeResult = removeRpc.result as { isError?: boolean; structuredContent: { removedUserId: string } };
	expect(removeResult.isError).toBeUndefined();
	expect(removeResult.structuredContent.removedUserId).toBe(victim.userId);

	// The victim's next tool call is 403 (membership re-checked per request).
	const httpRes = await exports.default.fetch(`${BASE_URL}/mcp`, {
		method: "POST",
		headers: {
			Host: new URL(BASE_URL).host,
			"Content-Type": "application/json",
			Accept: "application/json, text/event-stream",
			Authorization: `Bearer ${victim.accessToken}`,
		},
		body: JSON.stringify({ jsonrpc: "2.0", id: 204, method: "tools/call", params: { name: "list_orders", arguments: {} } }),
	});
	expect(httpRes.status).toBe(403);
});

it("update_company_settings validates input: bad currency, bad date, negative threshold, empty patch", async () => {
	const badCalls = [
		{ name: "update_company_settings", arguments: { currency: "US" } },
		{ name: "update_company_settings", arguments: { fiscalYearStart: "2025-01-01" } },
		{ name: "update_company_settings", arguments: { salesThreshold: -5 } },
		{ name: "update_company_settings", arguments: {} },
	];
	for (const params of badCalls) {
		const rpc = await callMcp("tools/call", params);
		const isError = rpc.error !== undefined || (rpc.result as { isError?: boolean })?.isError === true;
		expect(isError).toBe(true);
	}
});

it("sales tool input schemas expose question enums and no SQL field", async () => {
	const rpc = await callMcp("tools/list");
	const tools = rpc.result?.tools as ToolDefinition[];
	const byName = new Map(tools.map((t) => [t.name, t]));

	const answerProps = byName.get("answer_business_question")?.inputSchema?.properties ?? {};
	expect(answerProps.question?.enum).toHaveLength(10);
	expect(answerProps.question?.enum).toContain("monthly_revenue");
	expect(answerProps.question?.enum).toContain("top_products");
	expect(Object.keys(answerProps)).not.toContain("sql");

	const compareProps = byName.get("compare_designs")?.inputSchema?.properties ?? {};
	expect(compareProps.question?.enum).toEqual([
		"monthly_revenue",
		"top_products",
		"best_customers",
		"average_order_value",
		"units_sold_by_product",
	]);

	const describeProps = byName.get("describe_schema")?.inputSchema?.properties ?? {};
	expect(describeProps.scope?.enum).toEqual(["normalized", "staging", "all"]);
});

it("list_orders schema has filters, limit and cursor", async () => {
	const rpc = await callMcp("tools/list");
	const tools = rpc.result?.tools as ToolDefinition[];
	const byName = new Map(tools.map((t) => [t.name, t]));
	const props = byName.get("list_orders")?.inputSchema?.properties ?? {};
	expect(props.from).toBeTruthy();
	expect(props.to).toBeTruthy();
	expect(props.customer_id).toBeTruthy();
	expect(props.product_id).toBeTruthy();
	expect(props.limit).toBeTruthy();
	expect(props.cursor).toBeTruthy();
	expect(Object.keys(props)).not.toContain("sql");
	expect(Object.keys(props)).not.toContain("org_id");
});

it("get_sales_summary schema has group_by enum and no SQL", async () => {
	const rpc = await callMcp("tools/list");
	const tools = rpc.result?.tools as ToolDefinition[];
	const byName = new Map(tools.map((t) => [t.name, t]));
	const props = byName.get("get_sales_summary")?.inputSchema?.properties ?? {};
	expect(props.group_by?.enum).toEqual(["month", "product", "customer"]);
	expect(props.from).toBeTruthy();
	expect(props.to).toBeTruthy();
	expect(Object.keys(props)).not.toContain("sql");
	expect(Object.keys(props)).not.toContain("org_id");
});

it("create_order schema validates order_date, customer_id and items, no SQL", async () => {
	const rpc = await callMcp("tools/list");
	const tools = rpc.result?.tools as ToolDefinition[];
	const byName = new Map(tools.map((t) => [t.name, t]));
	const props = byName.get("create_order")?.inputSchema?.properties ?? {};
	expect(props.order_date).toBeTruthy();
	expect(props.customer_id).toBeTruthy();
	expect(props.items).toBeTruthy();
	expect(Object.keys(props)).not.toContain("sql");
	expect(Object.keys(props)).not.toContain("org_id");
	const itemSchema = (props.items as { items?: { type: string } })?.items;
	expect(itemSchema?.type).toBe("object");
});

it("no tool input schema accepts org_id or user_id — company comes only from the token", async () => {
	const rpc = await callMcp("tools/list");
	const tools = rpc.result?.tools as ToolDefinition[];
	const byName = new Map(tools.map((t) => [t.name, t]));
	for (const tool of tools) {
		const props = tool.inputSchema?.properties ?? {};
		expect(Object.keys(props)).not.toContain("org_id");
		expect(Object.keys(props)).not.toContain("user_id");
		expect(Object.keys(props)).not.toContain("organizationId");
	}
});

it("publishes no note resources or prompts after the notes removal", async () => {
	const templatesRpc = await callMcp("resources/templates/list");
	expect(templatesRpc.result?.resourceTemplates ?? []).toEqual([]);

	const resourcesRpc = await callMcp("resources/list");
	expect(resourcesRpc.result?.resources ?? []).toEqual([]);

	const promptsRpc = await callMcp("prompts/list");
	expect(promptsRpc.result?.prompts ?? []).toEqual([]);
});

it("rejects SQL text, bad dates, reversed ranges and oversized limits", async () => {
	const badCalls = [
		{ name: "answer_business_question", arguments: { question: "SELECT * FROM orders" } },
		{ name: "answer_business_question", arguments: { question: "monthly_revenue", from: "01/01/2025" } },
		{
			name: "answer_business_question",
			arguments: { question: "monthly_revenue", from: "2025-12-31", to: "2025-01-01" },
		},
		{ name: "answer_business_question", arguments: { question: "monthly_revenue", limit: 999 } },
		{ name: "compare_designs", arguments: { question: "revenue_by_category" } },
		{ name: "create_note", arguments: { title: "x", body: "y" } },
	];
	for (const params of badCalls) {
		const rpc = await callMcp("tools/call", params);
		const isError = rpc.error !== undefined || (rpc.result as { isError?: boolean })?.isError === true;
		expect(isError).toBe(true);
	}
});

it("rejects unknown prompts", async () => {
	const missingPrompt = await callMcp("prompts/get", {
		name: "does_not_exist",
		arguments: {},
	});
	expect(missingPrompt.error).toBeDefined();
	expect([-32601, -32602]).toContain(missingPrompt.error?.code);
});

it("no longer exposes the removed notes tools", async () => {
	const rpc = await callMcp("tools/call", {
		name: "create_note",
		arguments: { title: "x", body: "y" },
	});
	const isError = rpc.error !== undefined || (rpc.result as { isError?: boolean })?.isError === true;
	expect(isError).toBe(true);
});
