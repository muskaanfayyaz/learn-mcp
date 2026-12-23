#!/usr/bin/env node
/**
 * Copy the demo company's normalized sales data into your own company, so
 * your signed-in account (org_id from Step 4's D1 organizations) sees rows.
 *
 * Usage:
 *   npm run db:seed -- --org-id=<your-org-id>
 *   ORG_ID=<your-org-id> node --env-file=.dev.vars scripts/seed.mjs
 *
 * The numeric ids are reused per company on purpose: every key includes
 * org_id, so customer_id 1 under demo-org and customer_id 1 under your org
 * are different rows and every foreign key still resolves inside your org.
 * Running it again for an org that already has customers is a no-op.
 * The password is never printed; only host, database and role are shown.
 */
import pg from "pg";

const { Client } = pg;
const DEMO_ORG = "demo-org";

function pickConnectionString() {
	for (const name of ["MIGRATION_DATABASE_URL", "DATABASE_URL_UNPOOLED", "TEST_DATABASE_URL", "DATABASE_URL"]) {
		if (process.env[name]) return { name, value: process.env[name] };
	}
	return { name: null, value: null };
}

function describeTarget(connectionString) {
	try {
		const url = new URL(connectionString);
		return `host=${url.hostname} database=${url.pathname.replace(/^\//, "")} role=${url.username}`;
	} catch {
		return "host=<unparseable connection string>";
	}
}

const orgArg = process.argv.find((arg) => arg.startsWith("--org-id="))?.slice("--org-id=".length);
const targetOrg = orgArg ?? process.env.ORG_ID;

if (!targetOrg) {
	console.error("Usage: npm run db:seed -- --org-id=<your-org-id>  (the company id from Step 4; it is not a secret)");
	process.exit(1);
}
if (targetOrg === DEMO_ORG) {
	console.error(`Refusing to seed '${DEMO_ORG}': the migrations already loaded the demo company.`);
	process.exit(1);
}

const { name: envName, value: connectionString } = pickConnectionString();
if (!connectionString) {
	console.error("No connection string found. Set DATABASE_URL_UNPOOLED in .dev.vars (see .dev.vars.example).");
	process.exit(1);
}
console.log(`Seed target (${envName}): ${describeTarget(connectionString)}`);
console.log(`Copying company '${DEMO_ORG}' -> '${targetOrg}' ...`);

const client = new Client({ connectionString });
client.on("error", (error) => {
	console.error("Postgres client error:", error.message);
});

	try {
		await client.connect();
		await client.query("BEGIN");
		// FORCED RLS (0005) applies to the owner/seed role too, so set the
		// company for this transaction before writing business rows.
		await client.query("SELECT set_config('app.tenant_id', $1, true)", [targetOrg]);
		try {
		const { rows: demoCheck } = await client.query(
			"SELECT count(*)::int AS n FROM customers WHERE org_id = $1",
			[DEMO_ORG],
		);
		if (demoCheck[0].n === 0) {
			throw new Error(`No '${DEMO_ORG}' data found. Run npm run db:migrate first.`);
		}
		const { rows: existing } = await client.query(
			"SELECT count(*)::int AS n FROM customers WHERE org_id = $1",
			[targetOrg],
		);
		if (existing[0].n > 0) {
			await client.query("ROLLBACK");
			console.log(`Company '${targetOrg}' already has ${existing[0].n} customers; nothing copied.`);
			process.exit(0);
		}

		await client.query(
			`INSERT INTO categories (org_id, category_id, name)
			 SELECT $2, category_id, name FROM categories WHERE org_id = $1 ORDER BY category_id`,
			[DEMO_ORG, targetOrg],
		);
		await client.query(
			`INSERT INTO customers (org_id, customer_id, name, email, city)
			 SELECT $2, customer_id, name, email, city FROM customers WHERE org_id = $1 ORDER BY customer_id`,
			[DEMO_ORG, targetOrg],
		);
		await client.query(
			`INSERT INTO products (org_id, product_id, name, category_id, current_price)
			 SELECT $2, product_id, name, category_id, current_price FROM products WHERE org_id = $1 ORDER BY product_id`,
			[DEMO_ORG, targetOrg],
		);
		await client.query(
			`INSERT INTO orders (org_id, order_id, order_ref, order_date, customer_id)
			 SELECT $2, order_id, order_ref, order_date, customer_id FROM orders WHERE org_id = $1 ORDER BY order_id`,
			[DEMO_ORG, targetOrg],
		);
		await client.query(
			`INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
			 SELECT $2, order_id, product_id, quantity, unit_price FROM order_items WHERE org_id = $1 ORDER BY order_id, product_id`,
			[DEMO_ORG, targetOrg],
		);

		// Seeded ids are explicit; keep identity sequences ahead of every id in use.
		for (const [table, column] of [
			["customers", "customer_id"],
			["categories", "category_id"],
			["products", "product_id"],
			["orders", "order_id"],
		]) {
			await client.query(
				`SELECT setval(pg_get_serial_sequence($1, $2), (SELECT max(${column}) FROM ${table}))`,
				[table, column],
			);
		}

		const { rows: counts } = await client.query(
			`SELECT
				(SELECT count(*) FROM customers WHERE org_id = $1)::int AS customers,
				(SELECT count(*) FROM products WHERE org_id = $1)::int AS products,
				(SELECT count(*) FROM orders WHERE org_id = $1)::int AS orders,
				(SELECT count(*) FROM order_items WHERE org_id = $1)::int AS order_items`,
			[targetOrg],
		);
		await client.query("COMMIT");
		console.log(`Seeded company '${targetOrg}':`, counts[0]);
	} catch (error) {
		await client.query("ROLLBACK").catch(() => undefined);
		throw error;
	}
} finally {
	await client.end().catch(() => undefined);
}
