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
 * Connect, run `fn` with the client, and always end the client afterwards.
 * Step 6 swaps the connection string source to Hyperdrive inside this helper;
 * tool queries do not change.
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
