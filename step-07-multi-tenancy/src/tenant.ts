import type { McpRequestContext } from "@modelcontextprotocol/server";
import type { JWTPayload } from "jose";
import {
	buildMcpAuthInfo,
	getRequestIdentity,
	resolveRequestIdentity,
	type RequestIdentity,
} from "./identity.ts";

export type TenantContext = {
	orgId: string;
	userId: string;
	role: string;
	tier: "shared" | "enterprise";
	databaseBinding: string;
};

export const SHARED_HYPERDRIVE_BINDING = "SHARED_HYPERDRIVE";
export const ENTERPRISE_HYPERDRIVE_BINDING = "ENTERPRISE_HYPERDRIVE";

export type TenantEnvelope = {
	orgId: string;
	userId: string;
	requestId: string;
};

export type TenantResolutionResult =
	| { ok: true; tenant: TenantContext }
	| { ok: false; status: 401 | 403; error: string; description: string };

/**
 * Resolve the caller's tenant context once per request.
 *
 * The company comes only from the verified token (claims.org_id), never from
 * tool input. Membership and role are re-checked against D1 on every request
 * so a removed member or demoted admin loses access on the next call. Tier and
 * database binding are read from the tenants table (migrations/0002_tenants.sql)
 * and decide which Hyperdrive the router uses (defaulting to shared until the
 * table exists).
 */
export type TenantAuthEnv = {
	AUTH_DB: {
		prepare: (sql: string) => {
			bind: (...args: unknown[]) => { first: <T>() => Promise<T | null> };
		};
	};
};

export async function resolveTenant(
	env: TenantAuthEnv,
	claims: JWTPayload,
): Promise<TenantResolutionResult> {
	const resolved = await resolveRequestIdentity(env, claims);
	if (!resolved.ok) {
		return {
			ok: false,
			status: resolved.status,
			error: resolved.error,
			description: resolved.description,
		};
	}
	const identity = resolved.identity;

	let tier: "shared" | "enterprise" = "shared";
	let databaseBinding = SHARED_HYPERDRIVE_BINDING;
	try {
		const row = await env.AUTH_DB.prepare(
			'SELECT "tier", "database_binding" FROM "tenants" WHERE "org_id" = ? LIMIT 1',
		)
			.bind(identity.orgId)
			.first<{ tier: string; database_binding: string }>();
		if (row?.tier === "enterprise") {
			tier = "enterprise";
			databaseBinding = row.database_binding || ENTERPRISE_HYPERDRIVE_BINDING;
		} else {
			databaseBinding = row?.database_binding || SHARED_HYPERDRIVE_BINDING;
		}
	} catch {
		// The tenants table does not exist yet (step 4 adds it). Default to shared.
	}

	return {
		ok: true,
		tenant: {
			orgId: identity.orgId,
			userId: identity.userId,
			role: identity.role,
			tier,
			databaseBinding,
		},
	};
}

/**
 * Extract the verified tenant context from the MCP request context.
 * Throws if the context is missing or incomplete (defensive: the fetch handler
 * always resolves the tenant before tools run).
 */
export function getTenant(ctx?: McpRequestContext): TenantContext {
	const extra = ctx?.authInfo?.extra as { tenant?: TenantContext; identity?: TenantContext } | undefined;
	const candidate = extra?.tenant ?? extra?.identity;
	if (
		!candidate ||
		typeof candidate.orgId !== "string" ||
		typeof candidate.userId !== "string" ||
		typeof candidate.role !== "string" ||
		typeof candidate.tier !== "string" ||
		typeof candidate.databaseBinding !== "string"
	) {
		throw new Error("Missing verified tenant context on MCP server context.");
	}
	return {
		orgId: candidate.orgId,
		userId: candidate.userId,
		role: candidate.role,
		tier: candidate.tier as "shared" | "enterprise",
		databaseBinding: candidate.databaseBinding,
	};
}

/**
 * Build a Workers KV key scoped to the caller's company: `org:<orgId>:<parts>`.
 * Never a bare key — two companies can never share an entry.
 */
export function tenantKey(ctx: McpRequestContext, ...parts: string[]): string {
	const tenant = getTenant(ctx);
	return `org:${tenant.orgId}:${parts.join(":")}`;
}

/**
 * Build a Durable Object name scoped to the caller's company and user:
 * `org:<orgId>:user:<userId>`. Never from tool input.
 */
export function tenantObjectName(ctx: McpRequestContext): string {
	const tenant = getTenant(ctx);
	return `org:${tenant.orgId}:user:${tenant.userId}`;
}

/**
 * Build a tenant envelope carried by queue messages, Workflow params, tasks
 * and events. Handlers re-check membership/role before each write.
 */
export function tenantEnvelope(
	ctx: McpRequestContext,
	requestId: string,
): TenantEnvelope {
	const tenant = getTenant(ctx);
	return {
		orgId: tenant.orgId,
		userId: tenant.userId,
		requestId,
	};
}

// Re-exported for index.ts convenience: buildMcpAuthInfo puts the tenant
// context in authInfo.extra.tenant, and tools read it via getTenant.
export type { RequestIdentity };
export {
	buildMcpAuthInfo,
	getRequestIdentity,
	resolveRequestIdentity,
};
