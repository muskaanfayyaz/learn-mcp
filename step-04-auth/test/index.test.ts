import { applyD1Migrations } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { beforeAll, expect, it, vi } from "vite-plus/test";
import migrationSql from "../migrations/0001_better_auth.sql?raw";
import { resolveRequestIdentity } from "../src/identity.ts";
import { mcpHandler } from "../src/index.ts";

const BASE_URL = env.BETTER_AUTH_URL.replace(/\/+$/, "");

type JsonRpcResponse = {
	jsonrpc: "2.0";
	id: number;
	result?: Record<string, unknown>;
	error?: { code: number; message: string };
};

type ToolDefinition = {
	name: string;
	annotations?: {
		readOnlyHint?: boolean;
		destructiveHint?: boolean;
		idempotentHint?: boolean;
		openWorldHint?: boolean;
	};
};

type NoteSummary = {
	id: string;
	title: string;
	category: string;
	account: string | null;
	createdAt: string;
	body?: string;
};

type Note = NoteSummary & {
	body: string;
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

	// Restore admin membership for subsequent notes tests.
	await env.AUTH_DB.prepare(
		'INSERT INTO "member" ("id", "organizationId", "userId", "role", "createdAt") VALUES (?, ?, ?, ?, ?)',
	)
		.bind(crypto.randomUUID(), primaryOrgId, primaryUserId, "admin", new Date().toISOString())
		.run();
});

it("lists the five tools with read/write annotations", async () => {
	const rpc = await callMcp("tools/list");
	const tools = rpc.result?.tools as ToolDefinition[];
	expect(tools.map((t) => t.name).sort()).toEqual([
		"create_note",
		"delete_note",
		"get_note",
		"list_company_members",
		"list_notes",
	]);

	const byName = new Map(tools.map((t) => [t.name, t]));
	expect(byName.get("list_notes")?.annotations?.readOnlyHint).toBe(true);
	expect(byName.get("get_note")?.annotations?.readOnlyHint).toBe(true);
	expect(byName.get("list_company_members")?.annotations?.readOnlyHint).toBe(true);
	expect(byName.get("create_note")?.annotations?.readOnlyHint).toBe(false);
	expect(byName.get("create_note")?.annotations?.destructiveHint).toBe(false);
	expect(byName.get("delete_note")?.annotations?.readOnlyHint).toBe(false);
	expect(byName.get("delete_note")?.annotations?.destructiveHint).toBe(true);
});

it("scopes KV keys by orgId and userId so another user cannot read, list, or delete a note", async () => {
	const createdRpc = await callMcp("tools/call", {
		name: "create_note",
		arguments: {
			title: "Private pricing note",
			body: "Confidential discount tier for Primary User only.",
			category: "pricing",
			account: "Karachi Foods",
		},
	});
	const createdNote = (createdRpc.result as { structuredContent: { note: Note } }).structuredContent
		.note;

	// Verify exact KV key format: org:<orgId>:user:<userId>:note:<noteId>
	const expectedKey = `org:${primaryOrgId}:user:${primaryUserId}:note:${createdNote.id}`;
	expect(await env.NOTES.get(expectedKey, "text")).toBeTruthy();

	const otherUser = await mintOAuthAccessToken(
		"Other User",
		`other-${crypto.randomUUID().slice(0, 8)}@stockroom.example`,
		primaryOrgId,
	);
	expect(otherUser.orgId).toBe(primaryOrgId);

	// Other user cannot see the note in list_notes or resources/list.
	const otherListRpc = await callMcp(
		"tools/call",
		{ name: "list_notes", arguments: {} },
		1,
		otherUser.accessToken,
	);
	const otherNotes = (otherListRpc.result as { structuredContent: { notes: NoteSummary[] } })
		.structuredContent.notes;
	expect(otherNotes.some((n) => n.id === createdNote.id)).toBe(false);

	const otherResourcesRpc = await callMcp("resources/list", {}, 2, otherUser.accessToken);
	const otherResources = otherResourcesRpc.result?.resources as Array<{ uri: string }>;
	expect(otherResources.some((r) => r.uri === `note://${createdNote.id}`)).toBe(false);

	// Other user cannot read the note by ID via get_note or resources/read.
	const otherGetRpc = await callMcp(
		"tools/call",
		{ name: "get_note", arguments: { id: createdNote.id } },
		3,
		otherUser.accessToken,
	);
	const otherGetResult = otherGetRpc.result as {
		isError?: boolean;
		content: Array<{ type: string; text: string }>;
	};
	expect(otherGetResult.isError).toBe(true);
	expect(otherGetResult.content[0]?.text).toContain("was not found");

	const otherReadRpc = await callMcp(
		"resources/read",
		{ uri: `note://${createdNote.id}` },
		4,
		otherUser.accessToken,
	);
	expect(otherReadRpc.error?.code).toBe(-32602);

	// Other user cannot delete Primary User's note.
	const otherDeleteRpc = await callMcp(
		"tools/call",
		{ name: "delete_note", arguments: { id: createdNote.id } },
		5,
		otherUser.accessToken,
	);
	expect((otherDeleteRpc.result as { isError?: boolean }).isError).toBe(true);
	expect(await env.NOTES.get(expectedKey, "text")).toBeTruthy();

	await callMcp("tools/call", {
		name: "delete_note",
		arguments: { id: createdNote.id },
	});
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
});

it("creates, lists, reads, filters, paginates, and deletes notes in KV", async () => {
	const firstCreate = await callMcp("tools/call", {
		name: "create_note",
		arguments: {
			title: "Karachi Foods — price list",
			body: "Called Ali at Karachi Foods, wants a price list on Friday.",
			category: "pricing",
			account: "Karachi Foods",
		},
	});
	const createdOne = (firstCreate.result as { structuredContent: { note: Note } }).structuredContent
		.note;
	expect(createdOne.id).toMatch(/^note_/);
	expect(createdOne.category).toBe("pricing");
	expect(createdOne.account).toBe("Karachi Foods");

	const secondCreate = await callMcp("tools/call", {
		name: "create_note",
		arguments: {
			title: "Lahore Mart — onboarding follow-up",
			body: "Confirm POS sync credentials next Tuesday.",
			category: "follow_up",
			account: "Lahore Mart",
		},
	});
	const createdTwo = (secondCreate.result as { structuredContent: { note: Note } })
		.structuredContent.note;

	// list_notes returns summaries without full body text and supports category filtering.
	const pricingList = await callMcp("tools/call", {
		name: "list_notes",
		arguments: { category: "pricing" },
	});
	const pricingResult = pricingList.result as {
		structuredContent: { notes: NoteSummary[]; count: number };
	};
	expect(pricingResult.structuredContent.count).toBe(1);
	expect(pricingResult.structuredContent.notes[0]?.id).toBe(createdOne.id);
	expect(pricingResult.structuredContent.notes[0]?.body).toBeUndefined();

	// Pagination with limit=1 returns a cursor for the second page.
	const pageOne = await callMcp("tools/call", {
		name: "list_notes",
		arguments: { limit: 1 },
	});
	const pageOneResult = pageOne.result as {
		structuredContent: { notes: NoteSummary[]; hasMore: boolean; nextCursor: string | null };
	};
	expect(pageOneResult.structuredContent.notes).toHaveLength(1);
	expect(pageOneResult.structuredContent.hasMore).toBe(true);
	expect(pageOneResult.structuredContent.nextCursor).toBeTruthy();

	const pageTwo = await callMcp("tools/call", {
		name: "list_notes",
		arguments: { limit: 1, cursor: pageOneResult.structuredContent.nextCursor },
	});
	const pageTwoResult = pageTwo.result as {
		structuredContent: { notes: NoteSummary[] };
	};
	expect(pageTwoResult.structuredContent.notes).toHaveLength(1);
	expect(pageTwoResult.structuredContent.notes[0]?.id).not.toBe(
		pageOneResult.structuredContent.notes[0]?.id,
	);

	// get_note fetches the full body text.
	const fetched = await callMcp("tools/call", {
		name: "get_note",
		arguments: { id: createdOne.id },
	});
	const fetchedResult = fetched.result as {
		content: Array<{ type: string; text: string }>;
		structuredContent: { note: Note };
	};
	expect(fetchedResult.structuredContent.note.body).toBe(
		"Called Ali at Karachi Foods, wants a price list on Friday.",
	);
	expect(fetchedResult.content[0]?.text).toContain("Stored note data:");

	// delete_note removes the note so get_note subsequently reports not found.
	const deleted = await callMcp("tools/call", {
		name: "delete_note",
		arguments: { id: createdOne.id },
	});
	const deletedResult = deleted.result as {
		structuredContent: { deleted: boolean; id: string; title: string };
	};
	expect(deletedResult.structuredContent).toEqual({
		deleted: true,
		id: createdOne.id,
		title: "Karachi Foods — price list",
	});

	const afterDelete = await callMcp("tools/call", {
		name: "get_note",
		arguments: { id: createdOne.id },
	});
	const afterDeleteResult = afterDelete.result as {
		isError?: boolean;
		content: Array<{ type: string; text: string }>;
	};
	expect(afterDeleteResult.isError).toBe(true);
	expect(afterDeleteResult.content[0]?.text).toContain("list_notes");

	// Clean up second note.
	await callMcp("tools/call", {
		name: "delete_note",
		arguments: { id: createdTwo.id },
	});
});

it("returns recoverable errors for missing notes and rejects invalid schemas", async () => {
	const missingGet = await callMcp("tools/call", {
		name: "get_note",
		arguments: { id: "note_missing_12345" },
	});
	const missingGetResult = missingGet.result as {
		isError?: boolean;
		content: Array<{ type: string; text: string }>;
	};
	expect(missingGetResult.isError).toBe(true);
	expect(missingGetResult.content[0]?.text).toContain("list_notes");

	const missingDelete = await callMcp("tools/call", {
		name: "delete_note",
		arguments: { id: "note_missing_12345" },
	});
	const missingDeleteResult = missingDelete.result as {
		isError?: boolean;
		content: Array<{ type: string; text: string }>;
	};
	expect(missingDeleteResult.isError).toBe(true);
	expect(missingDeleteResult.content[0]?.text).toContain("nothing was deleted");

	const invalidId = await callMcp("tools/call", {
		name: "get_note",
		arguments: { id: "bad-id" },
	});
	const invalidIdResult = invalidId.result as {
		isError?: boolean;
		content: Array<{ type: string; text: string }>;
	};
	expect(invalidIdResult.isError).toBe(true);
	expect(invalidIdResult.content[0]?.text).toContain("list_notes");

	const invalidCreate = await callMcp("tools/call", {
		name: "create_note",
		arguments: { title: "   ", body: "Need price list", category: "unknown" },
	});
	const invalidCreateResult = invalidCreate.result as {
		isError?: boolean;
		content: Array<{ type: string; text: string }>;
	};
	expect(invalidCreateResult.isError).toBe(true);
	expect(invalidCreateResult.content[0]?.text).toContain("Title cannot be empty");

	const badListInput = await callMcp("tools/call", {
		name: "list_notes",
		arguments: { cursor: "   ", limit: 100 },
	});
	const badListResult = badListInput.result as {
		isError?: boolean;
		content: Array<{ type: string; text: string }>;
	};
	expect(badListResult.isError).toBe(true);
	expect(badListResult.content[0]?.text).toContain("Cursor cannot be empty");
	expect(badListResult.content[0]?.text).toContain("Limit cannot exceed 50");
});

it("returns a recoverable error if a KV record holds malformed JSON", async () => {
	const corruptKey = `org:${primaryOrgId}:user:${primaryUserId}:note:note_corrupt_1`;
	await env.NOTES.put(corruptKey, "{not-valid-json");

	const rpc = await callMcp("tools/call", {
		name: "get_note",
		arguments: { id: "note_corrupt_1" },
	});
	const result = rpc.result as {
		isError?: boolean;
		content: Array<{ type: string; text: string }>;
	};
	expect(result.isError).toBe(true);
	expect(result.content[0]?.text).toContain("list_notes");

	await env.NOTES.delete(corruptKey);
});

it("publishes notes as note://{id} resources and serves resources/list and resources/read", async () => {
	const templatesRpc = await callMcp("resources/templates/list");
	const templates = templatesRpc.result?.resourceTemplates as Array<{
		name: string;
		uriTemplate: string;
	}>;
	expect(templates).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				name: "note",
				uriTemplate: "note://{id}",
			}),
		]),
	);

	const createdRpc = await callMcp("tools/call", {
		name: "create_note",
		arguments: {
			title: "Islamabad Traders — Q4 reorder",
			body: "Needs 200 cartons by Friday afternoon.",
			category: "account",
			account: "Islamabad Traders",
		},
	});
	const createdNote = (createdRpc.result as { structuredContent: { note: Note } }).structuredContent
		.note;
	const noteUri = `note://${createdNote.id}`;

	const listRpc = await callMcp("resources/list");
	const resources = listRpc.result?.resources as Array<{
		uri: string;
		name: string;
		title?: string;
		mimeType?: string;
	}>;
	expect(resources).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				uri: noteUri,
				name: createdNote.id,
				title: "Islamabad Traders — Q4 reorder",
				mimeType: "text/plain",
			}),
		]),
	);

	const readRpc = await callMcp("resources/read", { uri: noteUri });
	const contents = readRpc.result?.contents as Array<{
		uri: string;
		mimeType?: string;
		text?: string;
	}>;
	expect(contents).toHaveLength(1);
	expect(contents[0]?.uri).toBe(noteUri);
	expect(contents[0]?.mimeType).toBe("text/plain");
	expect(contents[0]?.text).toContain("Stored note data: Needs 200 cartons by Friday afternoon.");

	const missingRead = await callMcp("resources/read", { uri: "note://note_missing_999" });
	expect(missingRead.error?.code).toBe(-32602);

	const invalidRead = await callMcp("resources/read", { uri: "note://bad-id" });
	expect(invalidRead.error?.code).toBe(-32602);

	await callMcp("tools/call", {
		name: "delete_note",
		arguments: { id: createdNote.id },
	});

	const listAfterDelete = await callMcp("resources/list");
	const remaining = listAfterDelete.result?.resources as Array<{ uri: string }>;
	expect(remaining.some((resource) => resource.uri === noteUri)).toBe(false);
});

it("acknowledges subscriptions/listen and notifies the handler bus when notes are created or deleted", async () => {
	const abortController = new AbortController();
	const listenResponse = await exports.default.fetch(`${BASE_URL}/mcp`, {
		method: "POST",
		signal: abortController.signal,
		headers: {
			Host: new URL(BASE_URL).host,
			"Content-Type": "application/json",
			Accept: "application/json, text/event-stream",
			Authorization: `Bearer ${accessToken}`,
			"MCP-Protocol-Version": "2026-07-28",
			"Mcp-Method": "subscriptions/listen",
		},
		body: JSON.stringify({
			jsonrpc: "2.0",
			id: 100,
			method: "subscriptions/listen",
			params: {
				_meta: {
					"io.modelcontextprotocol/protocolVersion": "2026-07-28",
					"io.modelcontextprotocol/clientInfo": { name: "vitest", version: "1.0.0" },
					"io.modelcontextprotocol/clientCapabilities": {},
				},
				notifications: {
					resourcesListChanged: true,
				},
			},
		}),
	});
	expect(listenResponse.status).toBe(200);
	expect(listenResponse.headers.get("content-type")).toContain("text/event-stream");

	const maybeReader = listenResponse.body?.getReader();
	expect(maybeReader).toBeDefined();
	if (!maybeReader) {
		throw new Error("Expected SSE response body");
	}
	const reader = maybeReader;

	const decoder = new TextDecoder();
	let buffer = "";

	while (!buffer.includes("\n\n")) {
		const { value, done } = await reader.read();
		if (done) {
			throw new Error("SSE stream closed before acknowledgment");
		}
		buffer += decoder.decode(value, { stream: true });
	}

	const frame = buffer.slice(0, buffer.indexOf("\n\n"));
	const dataLine = frame.split(/\r?\n/).find((line) => line.startsWith("data: "));
	expect(dataLine).toBeDefined();
	const ack = JSON.parse((dataLine ?? "").slice("data: ".length)) as {
		method: string;
		params?: { notifications?: { resourcesListChanged?: boolean } };
	};
	expect(ack.method).toBe("notifications/subscriptions/acknowledged");
	expect(ack.params?.notifications?.resourcesListChanged).toBe(true);

	abortController.abort();
	await reader.cancel();

	const resourcesChangedSpy = vi.spyOn(mcpHandler.notify, "resourcesChanged");
	try {
		const createdRpc = await callMcp("tools/call", {
			name: "create_note",
			arguments: {
				title: "Multan Retail — sample kit",
				body: "Ship product catalog tomorrow morning.",
				category: "follow_up",
			},
		});
		const createdNote = (createdRpc.result as { structuredContent: { note: Note } })
			.structuredContent.note;
		expect(resourcesChangedSpy).toHaveBeenCalledTimes(1);

		await callMcp("tools/call", {
			name: "delete_note",
			arguments: { id: createdNote.id },
		});
		expect(resourcesChangedSpy).toHaveBeenCalledTimes(2);
	} finally {
		resourcesChangedSpy.mockRestore();
	}
});

it("lists summarize_notes and builds prompt messages referencing tools and resources", async () => {
	const listRpc = await callMcp("prompts/list");
	const prompts = listRpc.result?.prompts as Array<{
		name: string;
		title?: string;
		arguments?: Array<{ name: string; required?: boolean }>;
	}>;
	expect(prompts).toEqual([
		expect.objectContaining({
			name: "summarize_notes",
			title: "Summarize Notes",
			arguments: [
				expect.objectContaining({
					name: "tag",
					required: false,
				}),
			],
		}),
	]);

	const allNotesPrompt = await callMcp("prompts/get", {
		name: "summarize_notes",
		arguments: {},
	});
	const allMessages = allNotesPrompt.result?.messages as Array<{
		role: string;
		content: { type: string; text: string };
	}>;
	expect(allMessages).toHaveLength(1);
	expect(allMessages[0]?.role).toBe("user");
	expect(allMessages[0]?.content.text).toContain("list_notes");
	expect(allMessages[0]?.content.text).toContain("get_note");
	expect(allMessages[0]?.content.text).toContain("note://");

	const taggedPrompt = await callMcp("prompts/get", {
		name: "summarize_notes",
		arguments: { tag: "pricing" },
	});
	const taggedMessages = taggedPrompt.result?.messages as Array<{
		role: string;
		content: { type: string; text: string };
	}>;
	expect(taggedMessages[0]?.content.text).toContain('matching "pricing"');

	const missingPrompt = await callMcp("prompts/get", {
		name: "does_not_exist",
		arguments: {},
	});
	expect(missingPrompt.error?.code).toBe(-32602);
});
