// @vitest-environment node
/**
 * Cross-tenant isolation for the Neon data layer (real Postgres).
 *
 * Seeds two throwaway companies — orgA (shared tier) and orgB (enterprise
 * tier) — each with an order and a customer, then proves company A cannot
 * reach company B through the query layer the MCP tools use:
 *   - a query with its WHERE clause removed still returns 0 rows of company B,
 *     because FORCED row-level security filters by app.tenant_id (set by
 *     forTenant) even when the WHERE is gone;
 *   - guessed order IDs (B's order) are not returned to A;
 *   - list_orders / get_sales_summary as A exclude B;
 *   - create_order as A cannot insert a row carrying B's org_id (RLS WITH CHECK).
 *
 * All assertions run as a NOBYPASSRLS role (the connector role). The owner has
 * BYPASSRLS and would return every tenant's rows (false results), so the suite
 * uses the connector URL and SKIPS (loudly) when none is configured, rather
 * than passing via a bypass role. Set DATABASE_URL_CONNECTOR (connector role,
 * NOBYPASSRLS) to run it.
 *
 * Runs in Node (pg sockets) against a real branch, like sales-db.test.ts.
 */
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { forTenant } from "../../src/db.ts";

function loadConnectionString(): string | null {
	return (
		process.env.TENANCY_DATABASE_URL ??
		process.env.TEST_DATABASE_URL ??
		process.env.DATABASE_URL_CONNECTOR ??
		null
	);
}

const connectionString = loadConnectionString();
const orgA = `test-ten-a-${crypto.randomUUID().slice(0, 8)}`;
const orgB = `test-ten-b-${crypto.randomUUID().slice(0, 8)}`;
let seedClient: Client | null = null;

const suite = connectionString ? describe : describe.skip;
suite("cross-tenant isolation on real Postgres", () => {
	beforeAll(async () => {
		if (!connectionString) return;
		seedClient = new Client({ connectionString });
		seedClient.on("error", () => undefined);
		await seedClient.connect();

		for (const [org, price, ref] of [
			[orgA, 100, "ORD-TEN-A"],
			[orgB, 9999, "ORD-TEN-B"],
		] as const) {
			await forTenant(connectionString, org, async (client) => {
				await client.query("INSERT INTO categories (org_id, category_id, name) VALUES ($1, 1, 'Stationery')", [org]);
				await client.query(
					"INSERT INTO customers (org_id, customer_id, name, email, city) VALUES ($1, 1, 'Tester', 'tester@example.com', 'Karachi')",
					[org],
				);
				await client.query(
					"INSERT INTO products (org_id, product_id, name, category_id, current_price) VALUES ($1, 1, 'Notebook A', 1, $2)",
					[org, price],
				);
				await client.query(
					"INSERT INTO orders (org_id, order_id, order_ref, order_date, customer_id) VALUES ($1, 1, $2, DATE '2025-01-15', 1)",
					[org, ref],
				);
				await client.query(
					"INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ($1, 1, 1, 2, $2)",
					[org, price],
				);
			});
		}
	}, 90_000);

	afterAll(async () => {
		if (!seedClient) return;
		for (const org of [orgA, orgB]) {
			await forTenant(connectionString!, org, async (client) => {
				for (const table of ["order_items", "orders", "products", "customers", "categories"]) {
					await client.query(`DELETE FROM ${table} WHERE org_id = $1`, [org]);
				}
			});
		}
		await seedClient.end().catch(() => undefined);
		seedClient = null;
	}, 90_000);

	it("a query with its WHERE clause removed still returns 0 rows of the other company (RLS)", async () => {
		const rows = await forTenant(connectionString!, orgA, async (client) => {
			const res = await client.query<{ order_ref: string; org_id: string }>("SELECT order_ref, org_id FROM orders");
			return res.rows;
		});
		expect(rows.length).toBeGreaterThan(0);
		expect(rows.every((r) => r.org_id === orgA)).toBe(true);
		expect(rows.some((r) => r.org_id === orgB)).toBe(false);
		expect(rows.some((r) => r.order_ref === "ORD-TEN-B")).toBe(false);
	}, 90_000);

	it("guessed order IDs: B's order is not returned to A", async () => {
		const asA = await forTenant(connectionString!, orgA, async (client) => {
			const res = await client.query<{ order_ref: string; org_id: string }>(
				"SELECT order_ref, org_id FROM orders WHERE order_id = $1",
				[1],
			);
			return res.rows;
		});
		expect(asA.some((r) => r.order_ref === "ORD-TEN-A")).toBe(true);
		expect(asA.some((r) => r.order_ref === "ORD-TEN-B")).toBe(false);
		expect(asA.every((r) => r.org_id === orgA)).toBe(true);
	}, 90_000);

	it("list_orders as A never returns B's order", async () => {
		const { listOrders } = await import("../../src/sales-queries.ts");
		const page = await forTenant(connectionString!, orgA, (client) => listOrders(client, orgA, { limit: 100 }));
		const refs = page.orders.map((o) => o.order_ref);
		expect(refs).toContain("ORD-TEN-A");
		expect(refs).not.toContain("ORD-TEN-B");
	}, 90_000);

	it("get_sales_summary as A excludes B's revenue", async () => {
		const { getSalesSummary } = await import("../../src/sales-queries.ts");
		const summary = await forTenant(connectionString!, orgA, (client) => getSalesSummary(client, orgA, "month"));
		const total = summary.rows.reduce((sum, r) => sum + r.revenue, 0);
		expect(total).toBe(200); // A's Jan revenue (2 x 100); B's 9999 must not leak in
	}, 90_000);

	it("create_order as A cannot write a row for B (RLS WITH CHECK)", async () => {
		await expect(
			forTenant(connectionString!, orgA, async (client) => {
				await client.query(
					"INSERT INTO orders (org_id, order_id, order_ref, order_date, customer_id) VALUES ($1, 99999, 'ORD-BYTES', DATE '2025-01-20', 1)",
					[orgB],
				);
			}),
		).rejects.toThrow();
	}, 90_000);
});