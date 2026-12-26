import { Client } from "pg";
import {
	ENTERPRISE_HYPERDRIVE_BINDING,
	SHARED_HYPERDRIVE_BINDING,
	type TenantContext,
} from "./tenant.ts";

/**
 * Tenant router: returns the connection string for the tenant's database.
 *
 * Shared-tier companies go through the shared Hyperdrive (the step-07 Neon
 * branch, row-level security on) with the company set for one transaction by
 * forTenant. Enterprise companies go through their own Hyperdrive pointing at
 * their own Neon database. The router reads the tenant's tier/databaseBinding
 * from the verified tenant context — tool code never sees which tier or which
 * Hyperdrive is in use; it only gets the connection string the router chose.
 *
 * Falls back to the DATABASE_URL secret when a Hyperdrive binding is not
 * configured (local dev, or before Hyperdrive is wired up).
 */
export function getTenantConnectionString(
	env: Env,
	tenant: TenantContext,
): string {
	const binding =
		tenant.databaseBinding === ENTERPRISE_HYPERDRIVE_BINDING
			? env.ENTERPRISE_HYPERDRIVE
			: env.SHARED_HYPERDRIVE;
	return binding?.connectionString ?? env.DATABASE_URL ?? "";
}

/**
 * Run `fn` inside ONE transaction on a fresh client for the tenant's database,
 * with `app.tenant_id` set to `tenant.orgId` for the duration of that
 * transaction only.
 *
 * The company comes only from the verified token (tenant.orgId), never from
 * tool input. The router picks the right Hyperdrive from tenant.tier; RLS then
 * filters every row. A fresh Client per tool call because Workers isolates
 * are shared across requests and tenants.
 */
export async function withTenant<T>(
	env: Env,
	tenant: TenantContext,
	fn: (client: Client) => Promise<T>,
): Promise<T> {
	return forTenant(getTenantConnectionString(env, tenant), tenant.orgId, fn);
}

/**
 * Create a node-postgres client for a single request.
 *
 * A fresh Client per tool call (never a module-level pool or singleton) because
 * Workers isolates are shared across requests and tenants. Attach the error
 * listener before connect(): without it, a dropped Neon connection surfaces as
 * an unhandled error event and can crash the request. Only the error message
 * is logged — never the connection string or any row data.
 */
 /**
 * Create a node-postgres client for a single request.
 *
 * A fresh Client per tool call (never a module-level pool or singleton) because
 * Workers isolates are shared across requests and tenants. Attach the error
 * listener before connect(): without it, a dropped Neon connection surfaces as
 * an unhandled error event and can crash the request. Only the error message
 * is logged — never the connection string or any row data.
 */
export function createDbClient(connectionString: string): Client {
	const client = new Client({ connectionString });
	client.on("error", (error) => {
		console.error("Postgres client error:", error.message);
	});
	return client;
}

/**
 * Run `fn` inside ONE transaction on a fresh client, with `app.tenant_id`
 * set to `orgId` for the duration of that transaction only.
 *
 * The company comes only from the verified token (identity.orgId), never from
 * tool input. set_config(..., true) is session-local but transaction-scoped:
 * it ends when the transaction commits/rolls back, so a pooled connection
 * never carries a company over to the next request (book lesson 19.9).
 *
 * Every business data tool uses forTenant; none call withDbClient directly.
 */
export async function forTenant<T>(
	connectionString: string,
	orgId: string,
	fn: (client: Client) => Promise<T>,
): Promise<T> {
	const client = createDbClient(connectionString);
	try {
		await client.connect();
		await client.query("BEGIN");
		await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
		const result = await fn(client);
		await client.query("COMMIT");
		return result;
	} catch (error) {
		await client.query("ROLLBACK").catch(() => undefined);
		throw error;
	} finally {
		await client.end().catch(() => undefined);
	}
}

/**
 * Connect, run `fn` with the client, and always end the client afterwards.
 * Used by the schema catalog path and migration/seed scripts where no tenant
 * scoping is needed (catalog queries don't touch business rows). The Worker's
 * data tools all use forTenant instead.
 */
export async function withDbClient<T>(
	connectionString: string,
	fn: (client: Client) => Promise<T>,
): Promise<T> {
	const client = createDbClient(connectionString);
	try {
		await client.connect();
		return await fn(client);
	} finally {
		await client.end().catch(() => undefined);
	}
}
