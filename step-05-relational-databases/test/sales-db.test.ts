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
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vite-plus/test";
import { withDbClient } from "../src/db.ts";
import {
	answerBusinessQuestion,
	compareDesigns,
	describeSchema,
} from "../src/sales-queries.ts";

function loadConnectionString(): string | null {
	if (process.env.TEST_DATABASE_URL) return process.env.TEST_DATABASE_URL;
	if (process.env.DATABASE_URL_UNPOOLED) return process.env.DATABASE_URL_UNPOOLED;
	try {
		const devVars = readFileSync(join(process.cwd(), ".dev.vars"), "utf8");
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
			await seedClient.query("INSERT INTO categories (org_id, category_id, name) VALUES ($1, 1, 'Stationery')", [org]);
			await seedClient.query(
				"INSERT INTO customers (org_id, customer_id, name, email, city) VALUES ($1, 1, 'Tester', 'tester@example.com', 'Karachi')",
				[org],
			);
			await seedClient.query(
				"INSERT INTO products (org_id, product_id, name, category_id, current_price) VALUES ($1, 1, 'Notebook A', 1, $2)",
				[org, price],
			);
			await seedClient.query(
				"INSERT INTO orders (org_id, order_id, order_ref, order_date, customer_id) VALUES ($1, 1, $2, DATE '2025-01-15', 1)",
				[org, ref],
			);
			await seedClient.query(
				"INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price) VALUES ($1, 1, 1, $2, $3)",
				[org, price === 100 ? 2 : 1, price],
			);
		}
		await seedClient.query(
			`INSERT INTO staging.flat_sales
			 (org_id, order_ref, order_date, customer_name, customer_email, customer_city, product_names, category_names, unit_prices, quantity)
			 VALUES
			 ($1, 'ORD-CMP-1', DATE '2025-02-01', 'Tester', 'tester@example.com', 'Karachi', 'Notebook A', 'Stationery', '50.00', 2),
			 ($1, 'ORD-CMP-2', DATE '2025-02-02', 'Tester', 'tester@example.com', 'Karachi', 'Notebook A; Sticky Notes', 'Stationery; Stationery', '10.00; 20.00', 3)`,
			[orgA],
		);
	}, 30_000);

	afterAll(async () => {
		if (!seedClient) return;
		for (const org of [orgA, orgB]) {
			await seedClient.query("DELETE FROM staging.flat_sales WHERE org_id = $1", [org]);
			for (const table of ["order_items", "orders", "products", "customers", "categories"]) {
				await seedClient.query(`DELETE FROM ${table} WHERE org_id = $1`, [org]);
			}
		}
		await seedClient.end().catch(() => undefined);
		seedClient = null;
	}, 30_000);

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
	}, 30_000);

	it("answerBusinessQuestion is scoped to the company in org_id", async () => {
		const rowsA = await withDbClient(connectionString ?? "", (client) =>
			answerBusinessQuestion(client, orgA, "monthly_revenue"),
		);
		expect(rowsA).toEqual([{ month: "2025-01", revenue: 200, orders: 1 }]);

		const rowsB = await withDbClient(connectionString ?? "", (client) =>
			answerBusinessQuestion(client, orgB, "monthly_revenue"),
		);
		expect(rowsB).toEqual([{ month: "2025-01", revenue: 9999, orders: 1 }]);

		const top = await withDbClient(connectionString ?? "", (client) =>
			answerBusinessQuestion(client, orgA, "top_products"),
		);
		expect(top).toEqual([{ product: "Notebook A", units: 2, revenue: 200 }]);
	}, 30_000);

	it("compareDesigns reports flat anomalies and the revenue difference", async () => {
		const comparison = await withDbClient(connectionString ?? "", (client) =>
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
	}, 30_000);
});
