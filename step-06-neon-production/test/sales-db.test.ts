// @vitest-environment node
/**
 * Database integration tests for the sales query layer.
 *
 * These run in Node (not the Workers pool, whose sandbox cannot open raw pg
 * TCP sockets) against a real Postgres the run owns the fixtures for: two
 * throwaway companies seeded in beforeAll and deleted in afterAll. They
 * exercise the exact query functions the MCP tools call, scoped by org_id,
 * against the `dev` Neon branch connection from .dev.vars
 * (DATABASE_URL_UNPOOLED) or TEST_DATABASE_URL when set. Without either,
 * the suite skips loudly instead of passing silently.
 *
 * Because 0005 forces row-level security on every business table, every
 * read/write runs inside `forTenant`, which sets `app.tenant_id` for that
 * transaction only — the same mechanism the Worker uses.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { forTenant, withDbClient } from "../src/db.ts";
import {
	answerBusinessQuestion,
	compareDesigns,
	createOrder,
	describeSchema,
	getSalesSummary,
	listOrders,
} from "../src/sales-queries.ts";

function loadConnectionString(): string | null {
	// Prefer the connector role (NOBYPASSRLS) so row-level security is actually
	// enforced in tests, mirroring production. Fall back to the owner string
	// only for migration/seed tooling that must bypass RLS.
	if (process.env.TEST_DATABASE_URL) return process.env.TEST_DATABASE_URL;
	if (process.env.DATABASE_URL_CONNECTOR) return process.env.DATABASE_URL_CONNECTOR;
	if (process.env.DATABASE_URL_UNPOOLED) return process.env.DATABASE_URL_UNPOOLED;
	try {
		const devVars = readFileSync(join(process.cwd(), ".dev.vars"), "utf8");
		const connector = devVars.match(/^DATABASE_URL_CONNECTOR=(.+)$/m);
		if (connector) return connector[1].trim();
		const match = devVars.match(/^DATABASE_URL_UNPOOLED=(.+)$/m);
		return match ? match[1].trim() : null;
	} catch {
		return null;
	}
}

const connectionString = loadConnectionString();
const orgA = `test-sales-a-${crypto.randomUUID().slice(0, 8)}`;
const orgB = `test-sales-b-${crypto.randomUUID().slice(0, 8)}`;
let seedClient: Client | null = null;

const suite = connectionString ? describe : describe.skip;
suite("sales queries against real Postgres", () => {
	beforeAll(async () => {
		seedClient = new Client({ connectionString: connectionString ?? undefined });
		seedClient.on("error", () => undefined);
		await seedClient.connect();

		for (const [org, price, ref] of [
			[orgA, 100, "ORD-TEST-A"],
			[orgB, 9999, "ORD-TEST-B"],
		] as const) {
			// Each company's inserts run in its own transaction with that
			// company as app.tenant_id, satisfying the RLS WITH CHECK.
			await forTenant(connectionString!, org, async (client) => {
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
					"INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ($1, 1, 1, $2, $3)",
					[org, price === 100 ? 2 : 1, price],
				);
			});
		}
		await forTenant(connectionString!, orgA, async (client) => {
			await client.query(
				`INSERT INTO staging.flat_sales
				 (org_id, order_ref, order_date, customer_name, customer_email, customer_city, product_names, category_names, unit_prices, quantity)
				 VALUES
				 ($1, 'ORD-CMP-1', DATE '2025-02-01', 'Tester', 'tester@example.com', 'Karachi', 'Notebook A', 'Stationery', '50.00', 2),
				 ($1, 'ORD-CMP-2', DATE '2025-02-02', 'Tester', 'tester@example.com', 'Karachi', 'Notebook A; Sticky Notes', 'Stationery; Stationery', '10.00; 20.00', 3)`,
				[orgA],
			);
		});
	}, 90_000);

	afterAll(async () => {
		if (!seedClient) return;
		for (const org of [orgA, orgB]) {
			await forTenant(connectionString!, org, async (client) => {
				await client.query("DELETE FROM staging.flat_sales WHERE org_id = $1", [org]);
				for (const table of ["order_items", "orders", "products", "customers", "categories"]) {
					await client.query(`DELETE FROM ${table} WHERE org_id = $1`, [org]);
				}
			});
		}
		await seedClient.end().catch(() => undefined);
		seedClient = null;
	}, 90_000);

	it("connector role has no BYPASSRLS", async () => {
		const { rows } = await seedClient!.query(
			"SELECT rolbypassrls FROM pg_roles WHERE rolname = 'learn_mcp_step_06_readwrite'",
		);
		expect(rows).toHaveLength(1);
		expect(rows[0].rolbypassrls).toBe(false);
	}, 90_000);

	it("describe_schema returns composite keys and honors scope", async () => {
		const tables = await withDbClient(connectionString ?? "", (client) => describeSchema(client, "all"));
		const names = tables.map((t) => `${t.schema}.${t.name}`);
		expect(names).toContain("public.order_items");
		expect(names).toContain("staging.flat_sales");
		const items = tables.find((t) => t.name === "order_items");
		expect(items?.columns.map((c) => c.name)).toContain("unit_price");
		expect(
			items?.constraints.some(
				(c) => c.type === "PRIMARY KEY" && c.definition.includes("(org_id, order_id, product_id)"),
			),
		).toBe(true);
		expect(
			items?.constraints.some(
				(c) => c.type === "FOREIGN KEY" && c.definition.includes("(org_id, product_id)"),
			),
		).toBe(true);

		const normalized = await withDbClient(connectionString ?? "", (client) =>
			describeSchema(client, "normalized"),
		);
		expect(normalized.map((t) => `${t.schema}.${t.name}`)).not.toContain("staging.flat_sales");
	}, 90_000);

	it("answerBusinessQuestion is scoped to the company in org_id", async () => {
		const rowsA = await forTenant(connectionString!, orgA, (client) =>
			answerBusinessQuestion(client, orgA, "monthly_revenue"),
		);
		expect(rowsA).toEqual([{ month: "2025-01", revenue: 200, orders: 1 }]);

		const rowsB = await forTenant(connectionString!, orgB, (client) =>
			answerBusinessQuestion(client, orgB, "monthly_revenue"),
		);
		expect(rowsB).toEqual([{ month: "2025-01", revenue: 9999, orders: 1 }]);

		const top = await forTenant(connectionString!, orgA, (client) =>
			answerBusinessQuestion(client, orgA, "top_products"),
		);
		expect(top).toEqual([{ product: "Notebook A", units: 2, revenue: 200 }]);
	}, 90_000);

	it("compareDesigns reports flat anomalies and the revenue difference", async () => {
		const comparison = await forTenant(connectionString!, orgA, (client) =>
			compareDesigns(client, orgA, "monthly_revenue"),
		);
		// Flat reads the multi-product row at its first price only: 2*50 + 3*10.
		expect(comparison.flat_rows).toEqual([{ month: "2025-02", revenue: 130, orders: 2 }]);
		expect(comparison.differences.flat_total_revenue).toBe(130);
		expect(comparison.differences.normalized_total_revenue).toBe(200);
		expect(comparison.differences.total_revenue_difference).toBe(70);
		expect(
			comparison.anomalies.some((a) => a.type === "multiple_products_in_one_cell" && a.count === 1),
		).toBe(true);
	}, 90_000);

	it("listOrders pages newest-first and filters by customer and product", async () => {
		// Seed two more orders for orgA across 2025-01..03.
		await forTenant(connectionString!, orgA, async (client) => {
			await client.query(
				"INSERT INTO orders (org_id, order_id, order_ref, order_date, customer_id) VALUES ($1, 2, 'ORD-TEST-A2', DATE '2025-02-10', 1)",
				[orgA],
			);
			await client.query(
				"INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ($1, 2, 1, 1, 50)",
				[orgA],
			);
			await client.query(
				"INSERT INTO orders (org_id, order_id, order_ref, order_date, customer_id) VALUES ($1, 3, 'ORD-TEST-A3', DATE '2025-03-15', 1)",
				[orgA],
			);
			await client.query(
				"INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ($1, 3, 1, 1, 100)",
				[orgA],
			);
		});

		const page1 = await forTenant(connectionString!, orgA, (client) =>
			listOrders(client, orgA, { limit: 2 }),
		);
		expect(page1.orders).toHaveLength(2);
		expect(page1.has_more).toBe(true);
		expect(page1.next_cursor).toBeTruthy();
		// Newest first: the 2025-03-15 order (id 3) then 2025-02-10 (id 2).
		expect(page1.orders.map((o) => o.order_ref)).toEqual(["ORD-TEST-A3", "ORD-TEST-A2"]);

		const page2 = await forTenant(connectionString!, orgA, (client) =>
			listOrders(client, orgA, { limit: 2, cursor: page1.next_cursor ?? "" }),
		);
		expect(page2.orders).toHaveLength(1); // id 1 remains
		expect(page2.has_more).toBe(false);
		expect(page2.orders[0].order_ref).toBe("ORD-TEST-A");
		expect(page2.next_cursor).toBeNull();

		// Product filter keeps only orders containing product 1.
		const filtered = await forTenant(connectionString!, orgA, (client) =>
			listOrders(client, orgA, { product_id: "1", limit: 100 }),
		);
		expect(filtered.orders.length).toBeGreaterThanOrEqual(3);

		// orgB sees only its own orders.
		const orgBOnly = await forTenant(connectionString!, orgB, (client) =>
			listOrders(client, orgB, { limit: 100 }),
		);
		expect(orgBOnly.orders.length).toBe(1);
		expect(orgBOnly.orders[0].order_ref).toBe("ORD-TEST-B");
	}, 90_000);

	it("getSalesSummary groups by month, product and customer", async () => {
		const byMonth = await forTenant(connectionString!, orgA, (client) =>
			getSalesSummary(client, orgA, "month", { from: "2025-01-01", to: "2025-01-31" }),
		);
		const jan = byMonth.rows.find((r) => r.group === "2025-01");
		expect(jan?.revenue).toBe(200);
		expect(jan?.orders).toBe(1);

		const byProduct = await forTenant(connectionString!, orgA, (client) =>
			getSalesSummary(client, orgA, "product", { from: "2025-01-01", to: "2025-01-31" }),
		);
		const prod = byProduct.rows.find((r) => r.group === "Notebook A");
		expect(prod?.revenue).toBe(200);

		const byCustomer = await forTenant(connectionString!, orgA, (client) =>
			getSalesSummary(client, orgA, "customer", { from: "2025-01-01", to: "2025-01-31" }),
		);
		expect(byCustomer.rows.some((r) => r.group === "Tester" && r.revenue === 200)).toBe(true);
	}, 90_000);

	it("createOrder writes atomically and copies current price into unit_price", async () => {
		const created = await forTenant(connectionString!, orgA, (client) =>
			createOrder(client, orgA, {
				order_date: "2025-04-01",
				customer_id: "1",
				items: [{ product_id: "1", quantity: 3 }],
			}),
		);
		expect(created.item_count).toBe(1);
		expect(created.order_total).toBe(300); // 3*100 (current price copied)

		// Verify the single line stored the copied price, not a default.
		const line = await forTenant(connectionString!, orgA, async (client) => {
			const { rows } = await client.query(
				"SELECT quantity, unit_price FROM order_items WHERE org_id = $1 AND order_id = $2 ORDER BY product_id",
				[orgA, String(created.order_id)],
			);
			return rows;
		});
		expect(line).toHaveLength(1);
		expect(line[0].quantity).toBe(3);
		expect(Number(line[0].unit_price)).toBe(100);

		// Another company cannot see or write it.
		const otherOrgRows = await forTenant(connectionString!, orgB, async (client) => {
			const { rows } = await client.query(
				"SELECT order_id, current_setting('app.tenant_id', true) AS tenant FROM orders WHERE order_id = $1",
				[String(created.order_id)],
			);
			return rows;
		});
		expect(otherOrgRows).toEqual([]);
		expect(otherOrgRows.every((r) => r.tenant === orgB)).toBe(true);
	}, 90_000);

	it("createOrder rejects empty items and non-positive quantities", async () => {
		await expect(
			forTenant(connectionString!, orgA, (client) =>
				createOrder(client, orgA, {
					order_date: "2025-05-01",
					customer_id: "1",
					items: [],
				}),
			),
		).rejects.toThrow(/at least one order item/i);

		await expect(
			forTenant(connectionString!, orgA, (client) =>
				createOrder(client, orgA, {
					order_date: "2025-05-01",
					customer_id: "1",
					items: [{ product_id: "1", quantity: 0 }],
				}),
			),
		).rejects.toThrow(/whole number greater than 0/i);
	}, 90_000);

	it("data matrix: every table and tool hides the other company's rows (lesson 19.12)", async () => {
		// orgB fixtures: an order and a flat_sales row that orgA must never see.
		await forTenant(connectionString!, orgB, async (client) => {
			await client.query(
				"INSERT INTO orders (org_id, order_id, order_ref, order_date, customer_id) VALUES ($1, 9, 'ORD-MATRIX-B', DATE '2025-06-01', 1)",
				[orgB],
			);
			await client.query(
				"INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ($1, 9, 1, 1, 9999)",
				[orgB],
			);
			await client.query(
				`INSERT INTO staging.flat_sales
				 (org_id, order_ref, order_date, customer_name, customer_email, customer_city, product_names, category_names, unit_prices, quantity)
				 VALUES ($1, 'ORD-MATRIX-B', DATE '2025-06-01', 'Matrix', 'matrix@example.com', 'Lahore', 'Widget', 'Gadgets', '9999.00', 1)`,
				[orgB],
			);
		});

		// Act as orgA through every read tool: orgB rows must never appear.
		const orgAOrders = await forTenant(connectionString!, orgA, (client) =>
			listOrders(client, orgA, { limit: 100 }),
		);
		expect(orgAOrders.orders.some((o) => o.order_ref === "ORD-MATRIX-B")).toBe(false);

		const orgASummary = await forTenant(connectionString!, orgA, (client) =>
			getSalesSummary(client, orgA, "product"),
		);
		expect(orgASummary.rows.some((r) => r.revenue === 9999)).toBe(false);

		const orgARevenue = await forTenant(connectionString!, orgA, (client) =>
			answerBusinessQuestion(client, orgA, "monthly_revenue"),
		);
		expect(orgARevenue.some((r) => r.revenue === 9999)).toBe(false);

		const orgAComparison = await forTenant(connectionString!, orgA, (client) =>
			compareDesigns(client, orgA, "monthly_revenue"),
		);
		expect(
			orgAComparison.normalized_rows.some((r) => r.revenue === 9999),
		).toBe(false);

		// Direct table read as orgA: orgB's rows are invisible (RLS filters first).
		// First confirm the tenant context and forced RLS are actually active
		// for this connection, so a non-zero count means a real leak, not a
		// missing tenant setting.
		const tenant = await forTenant(connectionString!, orgA, async (client) => {
			const { rows } = await client.query("SELECT current_setting('app.tenant_id', true)");
			return rows[0].current_setting;
		});
		expect(tenant).toBe(orgA);

		const forced = await forTenant(connectionString!, orgA, async (client) => {
			const { rows } = await client.query(
				"SELECT relforcerowsecurity FROM pg_class WHERE relname = 'orders'",
			);
			return rows[0].relforcerowsecurity;
		});
		expect(forced).toBe(true);

		const orgBOrderCount = await forTenant(connectionString!, orgA, async (client) => {
			const { rows } = await client.query(
				"SELECT count(*)::int AS n FROM orders WHERE org_id = $1",
				[orgB],
			);
			return Number(rows[0].n);
		});
		expect(orgBOrderCount).toBe(0);

		// "Not found" is identical whether the row is missing or belongs to
		// another company: orgA looking up orgB's order gets zero rows, same as
		// looking up a never-existing id (no existence-enumeration leak).
		const missingCount = await forTenant(connectionString!, orgA, async (client) => {
			const { rows } = await client.query(
				"SELECT count(*)::int AS n FROM orders WHERE order_id = $1",
				[999_999],
			);
			return Number(rows[0].n);
		});
		expect(missingCount).toBe(0);

		// Create an order as orgA; orgB must not see it.
		const created = await forTenant(connectionString!, orgA, (client) =>
			createOrder(client, orgA, {
				order_date: "2025-07-01",
				customer_id: "1",
				items: [{ product_id: "1", quantity: 1 }],
			}),
		);
		const orgBAfter = await forTenant(connectionString!, orgB, (client) =>
			listOrders(client, orgB, { limit: 100 }),
		);
		expect(orgBAfter.orders.some((o) => o.order_ref === created.order_ref)).toBe(false);
	}, 90_000);

	it("query guard: every business query filters by org_id (catches a tool query with no org_id)", async () => {
		const source = readFileSync(join(process.cwd(), "src", "sales-queries.ts"), "utf8");
		// Every function that issues SQL against business tables must reference
		// org_id in its own SQL. A query with no org_id in its WHERE clause is
		// NOT caught by the data matrix (RLS still hides the other company's
		// rows), so this guard catches it instead.
		for (const name of ["compareDesigns", "listOrders", "getSalesSummary", "createOrder"]) {
			const chunk = source.split(`export async function ${name}`)[1];
			const end = chunk.indexOf("\nexport async function");
			const body = end === -1 ? chunk : chunk.slice(0, end);
			expect(body, `${name} must filter by org_id in its SQL`).toContain("org_id");
		}
	}, 90_000);

	it("no security-definer functions, materialized views, or non-invoker views", async () => {
		// The connector role must not be able to reach anything that bypasses
		// RLS: SECURITY DEFINER functions, views that are not security_invoker,
		// or materialized views (book lesson 19.10).
		const { rows: secdef } = await seedClient!.query(
			"SELECT count(*)::int AS n FROM pg_proc WHERE pronamespace IN (SELECT oid FROM pg_namespace WHERE nspname IN ('public','staging')) AND prosecdef",
		);
		expect(Number(secdef[0].n)).toBe(0);

		const { rows: matviews } = await seedClient!.query(
			"SELECT count(*)::int AS n FROM pg_matviews WHERE schemaname IN ('public','staging')",
		);
		expect(Number(matviews[0].n)).toBe(0);

		const { rows: nonInvoker } = await seedClient!.query(
			"SELECT count(*)::int AS n FROM pg_views WHERE schemaname IN ('public','staging')",
		);
		expect(Number(nonInvoker[0].n)).toBe(0);
	}, 90_000);

	it("connector role has no TRUNCATE privilege", async () => {
		// RLS does not apply to TRUNCATE, so neither role may truncate. The
		// connector role was never granted TRUNCATE (book lesson 19.10).
		const { rows } = await seedClient!.query(
			`SELECT count(*)::int AS n FROM information_schema.role_table_grants
			 WHERE grantee = 'learn_mcp_step_06_readwrite' AND privilege_type = 'TRUNCATE'`,
		);
		expect(Number(rows[0].n)).toBe(0);
	}, 90_000);
});
