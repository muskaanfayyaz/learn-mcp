import { applyD1Migrations } from "cloudflare:test";
import { env, exports } from "cloudflare:workers";
import { beforeAll, describe, expect, it } from "vite-plus/test";
import migrationSql from "../migrations/0001_better_auth.sql?raw";
import { createCimdFetch } from "../src/cimd-fetch.ts";

const BASE_URL = env.BETTER_AUTH_URL.replace(/\/+$/, "");

beforeAll(async () => {
	const queries = migrationSql
		.split(";")
		.map((statement) => statement.trim())
		.filter(Boolean);
	await applyD1Migrations(env.AUTH_DB, [{ name: "0001_better_auth.sql", queries }]);
});

describe("Better Auth MCP & OAuth discovery", () => {
	it("publishes protected resource metadata for /mcp", async () => {
		for (const path of [
			"/.well-known/oauth-protected-resource",
			"/.well-known/oauth-protected-resource/mcp",
		]) {
			const response = await exports.default.fetch(`${BASE_URL}${path}`);
			expect(response.status).toBe(200);
			const body = (await response.json()) as {
				resource: string;
				authorization_servers: string[];
				bearer_methods_supported: string[];
			};
			expect(body.resource).toBe(`${BASE_URL}/mcp`);
			expect(body.authorization_servers).toContain(`${BASE_URL}/api/auth`);
			expect(body.bearer_methods_supported).toContain("header");
		}
	});

	it("advertises both CIMD and DCR fallback in authorization server metadata", async () => {
		for (const path of [
			"/.well-known/oauth-authorization-server",
			"/.well-known/oauth-authorization-server/api/auth",
		]) {
			const response = await exports.default.fetch(`${BASE_URL}${path}`);
			expect(response.status).toBe(200);
			const body = (await response.json()) as {
				issuer: string;
				authorization_endpoint: string;
				token_endpoint: string;
				registration_endpoint?: string;
				client_id_metadata_document_supported?: boolean;
				code_challenge_methods_supported?: string[];
			};
			expect(body.issuer).toBe(`${BASE_URL}/api/auth`);
			expect(body.authorization_endpoint).toBe(`${BASE_URL}/api/auth/oauth2/authorize`);
			expect(body.token_endpoint).toBe(`${BASE_URL}/api/auth/oauth2/token`);
			expect(body.client_id_metadata_document_supported).toBe(true);
			expect(body.registration_endpoint).toBe(`${BASE_URL}/api/auth/oauth2/register`);
			expect(body.code_challenge_methods_supported).toContain("S256");
		}
	});

	it("disables the standalone JWT /api/auth/token endpoint", async () => {
		const response = await exports.default.fetch(`${BASE_URL}/api/auth/token`);
		expect(response.status).toBe(404);
	});

	it("creates a personal company with admin role on first sign-up and sets activeOrganizationId", async () => {
		const email = `ada-${crypto.randomUUID().slice(0, 8)}@stockroom.example`;
		const signUpResponse = await exports.default.fetch(`${BASE_URL}/api/auth/sign-up/email`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({
				name: "Ada Lovelace",
				email,
				password: "correct-horse-battery-staple",
			}),
		});
		expect(signUpResponse.status).toBe(200);
		expect(signUpResponse.headers.get("set-auth-jwt")).toBeNull();

		const cookieHeader = signUpResponse.headers.get("set-cookie");
		expect(cookieHeader).toBeTruthy();

		const sessionCookie = cookieHeader!
			.split(",")
			.map((part) => part.split(";")[0]?.trim())
			.filter(Boolean)
			.join("; ");

		const sessionResponse = await exports.default.fetch(`${BASE_URL}/api/auth/get-session`, {
			headers: { Cookie: sessionCookie },
		});
		expect(sessionResponse.status).toBe(200);
		const sessionData = (await sessionResponse.json()) as {
			user: { id: string; email: string };
			session: { activeOrganizationId?: string | null };
		};
		expect(sessionData.user.email).toBe(email);
		expect(sessionData.session.activeOrganizationId).toBeTruthy();

		const membership = await env.AUTH_DB.prepare(
			'SELECT "organizationId", "role" FROM "member" WHERE "userId" = ?',
		)
			.bind(sessionData.user.id)
			.first<{ organizationId: string; role: string }>();

		expect(membership?.organizationId).toBe(sessionData.session.activeOrganizationId);
		expect(membership?.role).toBe("admin");
	});
});

describe("CIMD metadata transport", () => {
	it.each([301, 302, 303, 307, 308])(
		"refuses CIMD HTTP redirect status %i",
		async (status) => {
			const transport = createCimdFetch(
				async () =>
					new Response(null, {
						status,
						headers: { Location: "https://evil.example/client.json" },
					}),
			);
			await expect(transport("https://client.example/oauth/client.json")).rejects.toThrow(
				`redirect status ${status}`,
			);
		},
	);

	it("lets 304 Not Modified responses pass through for If-None-Match revalidation", async () => {
		const transport = createCimdFetch(
			async () =>
				new Response(null, {
					status: 304,
					headers: { ETag: '"v1"' },
				}),
		);
		const response = await transport("https://client.example/oauth/client.json", {
			headers: { "If-None-Match": '"v1"' },
		});
		expect(response.status).toBe(304);
		expect(response.headers.get("etag")).toBe('"v1"');
	});
});
