import type { AuthInfo, McpRequestContext } from "@modelcontextprotocol/server";
import type { JWTPayload } from "jose";

export type RequestIdentity = {
	userId: string;
	orgId: string;
	role: string;
};

export type IdentityResolutionResult =
	| { ok: true; identity: RequestIdentity }
	| { ok: false; status: 401 | 403; error: string; description: string };

/**
 * Resolve the caller's verified user ID, active company (from the OAuth access
 * token, never from tool input), and live company role from D1 on every request.
 */
export async function resolveRequestIdentity(
	env: Env,
	claims: JWTPayload,
): Promise<IdentityResolutionResult> {
	const userId = typeof claims.sub === "string" ? claims.sub.trim() : "";
	if (!userId) {
		return {
			ok: false,
			status: 401,
			error: "invalid_token",
			description: "Access token is missing a subject (sub) claim.",
		};
	}

	const orgId = typeof claims.org_id === "string" ? claims.org_id.trim() : "";
	if (!orgId) {
		return {
			ok: false,
			status: 403,
			error: "forbidden",
			description: "Access token is not scoped to a company workspace (missing org_id claim).",
		};
	}

	// Re-check membership and role in D1 on every request so removal or role
	// changes take effect immediately without waiting for token expiry.
	const membership = await env.AUTH_DB.prepare(
		'SELECT "role" FROM "member" WHERE "organizationId" = ? AND "userId" = ? LIMIT 1',
	)
		.bind(orgId, userId)
		.first<{ role: string }>();

	if (!membership) {
		return {
			ok: false,
			status: 403,
			error: "forbidden",
			description: "You are no longer a member of the selected company.",
		};
	}

	return {
		ok: true,
		identity: {
			userId,
			orgId,
			role: membership.role,
		},
	};
}

export function buildMcpAuthInfo(
	request: Request,
	claims: JWTPayload,
	resource: string,
	identity: RequestIdentity,
): AuthInfo {
	const authHeader = request.headers.get("authorization") ?? "";
	const token = authHeader.replace(/^(Bearer|DPoP)\s+/i, "").trim();
	const scopes = typeof claims.scope === "string" ? claims.scope.split(/\s+/).filter(Boolean) : [];
	const clientId =
		typeof claims.azp === "string"
			? claims.azp
			: typeof claims.client_id === "string"
				? claims.client_id
				: "";

	return {
		token,
		clientId,
		scopes,
		...(typeof claims.exp === "number" && { expiresAt: claims.exp }),
		resource: new URL(resource),
		extra: { identity },
	};
}

export function getRequestIdentity(ctx?: McpRequestContext): RequestIdentity {
	const extra = ctx?.authInfo?.extra as { identity?: unknown } | undefined;
	const candidate = extra?.identity as Partial<RequestIdentity> | undefined;
	if (
		!candidate ||
		typeof candidate.userId !== "string" ||
		typeof candidate.orgId !== "string" ||
		typeof candidate.role !== "string"
	) {
		throw new Error("Missing verified request identity on MCP server context.");
	}
	return {
		userId: candidate.userId,
		orgId: candidate.orgId,
		role: candidate.role,
	};
}
