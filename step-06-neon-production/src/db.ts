import { Client } from "pg";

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
