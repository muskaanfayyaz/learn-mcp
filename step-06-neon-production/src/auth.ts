import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import type { GenericEndpointContext } from "@better-auth/core";
import { betterAuth, type BetterAuthOptions } from "better-auth";
import { jwt, organization } from "better-auth/plugins";
import { fetchClientMetadataResource } from "./cimd-fetch.ts";

export const MCP_SCOPES = ["openid", "profile", "email", "offline_access", "mcp:tools"] as const;

type PersonalOrgUser = {
	id: string;
	name?: string | null;
	email?: string | null;
};

async function ensurePersonalOrganization(
	context: GenericEndpointContext["context"],
	user: PersonalOrgUser,
): Promise<string> {
	const existingMemberships = await context.adapter.findMany<{ organizationId: string }>({
		model: "member",
		where: [{ field: "userId", value: user.id }],
		limit: 1,
	});
	if (existingMemberships[0]?.organizationId) {
		return existingMemberships[0].organizationId;
	}

	const label = (user.name || user.email?.split("@")[0] || "Personal").trim();
	const slugBase =
		label
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, "-")
			.replace(/^-|-$/g, "")
			.slice(0, 24) || "workspace";

	const org = await context.adapter.create<{ id: string }>({
		model: "organization",
		data: {
			name: `${label}'s Workspace`,
			slug: `${slugBase}-${crypto.randomUUID().slice(0, 8)}`,
			createdAt: new Date(),
		},
	});

	await context.adapter.create({
		model: "member",
		data: {
			organizationId: org.id,
			userId: user.id,
			role: "admin",
			createdAt: new Date(),
		},
	});

	return org.id;
}

export type AuthConfigInputs = {
	database: BetterAuthOptions["database"];
	baseURL: string;
	secret: string;
};

export function buildAuthOptions({ database, baseURL, secret }: AuthConfigInputs) {
	const normalizedBaseUrl = baseURL.replace(/\/+$/, "");
	const resource = `${normalizedBaseUrl}/mcp`;

	return {
		database,
		baseURL: normalizedBaseUrl,
		secret,
		emailAndPassword: {
			enabled: true,
		},
		// Required when pairing jwt() with @better-auth/mcp: prevents session JWTs
		// from /api/auth/token or set-auth-jwt headers from sharing the MCP access
		// token signing key without OAuth resource/consent binding.
		disabledPaths: ["/token"],
		advanced: {
			ipAddress: {
				ipAddressHeaders: ["cf-connecting-ip"],
			},
		},
		databaseHooks: {
			user: {
				create: {
					after: async (user, ctx) => {
						if (!ctx) return;
						await ensurePersonalOrganization(ctx.context, user);
					},
				},
			},
			session: {
				create: {
					before: async (session, ctx) => {
						if (!ctx) return;
						const activeOrgId =
							typeof session.activeOrganizationId === "string" &&
							session.activeOrganizationId.length > 0
								? session.activeOrganizationId
								: null;
						if (activeOrgId) return;

						const foundUser = await ctx.context.internalAdapter.findUserById(session.userId);
						const orgId = await ensurePersonalOrganization(
							ctx.context,
							foundUser ?? { id: session.userId },
						);
						return {
							data: {
								...session,
								activeOrganizationId: orgId,
							},
						};
					},
				},
			},
		},
		plugins: [
			jwt({
				disableSettingJwtHeader: true,
			}),
			organization({
				creatorRole: "admin",
				allowUserToCreateOrganization: true,
			}),
			mcp({
				loginPage: "/sign-in",
				consentPage: "/consent",
				resource,
				scopes: [...MCP_SCOPES],
				// Keep DCR enabled only as the backward-compatible fallback the MCP
				// spec still allows; CIMD (below) is preferred.
				allowDynamicClientRegistration: true,
				allowUnauthenticatedClientRegistration: true,
				clientRegistrationDefaultApplicationType: "infer",
				clientRegistrationDefaultScopes: [...MCP_SCOPES],
				refreshTokenReuseInterval: 30,
				resourceSeedScope: "process",
				postLogin: {
					page: "/select-organization",
					shouldRedirect: async ({ session }) => !session.activeOrganizationId,
					consentReferenceId: ({ session }) =>
						(session.activeOrganizationId as string | undefined) ?? undefined,
				},
				customAccessTokenClaims: ({ referenceId }) => (referenceId ? { org_id: referenceId } : {}),
			}),
			cimd({
				fetchClientMetadataResource,
				metadataProfile: "mcp-2026-07-28",
				metadataStaleIfError: "6h",
			}),
		],
	} satisfies BetterAuthOptions;
}

export function createAuth(env: Env, requestOrigin?: string) {
	const baseURL = env.BETTER_AUTH_URL || requestOrigin || "http://localhost:8787";
	return betterAuth(
		buildAuthOptions({
			database: env.AUTH_DB,
			baseURL,
			secret: env.BETTER_AUTH_SECRET,
		}),
	);
}

export type AppAuth = ReturnType<typeof createAuth>;
