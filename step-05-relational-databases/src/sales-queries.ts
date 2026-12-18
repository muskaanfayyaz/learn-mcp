import type { Client } from "pg";

/**
 * Fixed, parameterized sales queries over Neon.
 *
 * The model chooses a named question from an enum; it can never supply SQL,
 * table names, or column names. Every query is scoped with
 * `org_id = $1` where $1 is the company resolved from the verified token —
 * never from tool input — so one company can never read another's rows.
 * Dates and limits are bound parameters too ($2/$3/$4), never interpolated.
 */

export const BUSINESS_QUESTIONS = [
	"monthly_revenue",
	"revenue_by_category",
	"top_products",
	"best_customers",
	"average_order_value",
	"revenue_by_city",
	"orders_by_customer",
	"repeat_customers",
	"units_sold_by_product",
	"largest_orders",
] as const;
export type BusinessQuestion = (typeof BUSINESS_QUESTIONS)[number];

export const COMPARE_QUESTIONS = [
	"monthly_revenue",
	"top_products",
	"best_customers",
	"average_order_value",
	"units_sold_by_product",
] as const;
export type CompareQuestion = (typeof COMPARE_QUESTIONS)[number];

export const SCHEMA_SCOPES = ["normalized", "staging", "all"] as const;
export type SchemaScope = (typeof SCHEMA_SCOPES)[number];

export interface BusinessParams {
	from?: string;
	to?: string;
	limit?: number;
}

export type SalesRow = Record<string, string | number | null>;

function num(value: unknown): number {
	const parsed = Number(value ?? 0);
	return Number.isFinite(parsed) ? parsed : 0;
}

function int(value: unknown): number {
	return Math.trunc(num(value));
}

function text(value: unknown): string {
	return String(value ?? "");
}

function dateText(value: unknown): string | null {
	if (value === null || value === undefined) return null;
	if (value instanceof Date) return value.toISOString().slice(0, 10);
	return String(value).slice(0, 10);
}

function round2(value: number): number {
	return Math.round(value * 100) / 100;
}

type NormalizedQuery = (
	client: Client,
	orgId: string,
	params: Required<Pick<BusinessParams, "limit">> & BusinessParams,
) => Promise<SalesRow[]>;

// Shared date window for order-based queries. $2/$3 are bound by each query
// as `from`/`to` (or null); the org is always $1.
const DATE_FILTER = "($2::date IS NULL OR o.order_date >= $2::date) AND ($3::date IS NULL OR o.order_date <= $3::date)";

const NORMALIZED_QUERIES: Record<BusinessQuestion, NormalizedQuery> = {
	monthly_revenue: async (client, orgId, params) => {
		const { rows } = await client.query(
			`SELECT to_char(date_trunc('month', o.order_date), 'YYYY-MM') AS month,
			        sum(i.quantity * i.unit_price)::float8 AS revenue,
			        count(DISTINCT o.order_id)::int AS orders
			 FROM order_items i
			 JOIN orders o ON o.org_id = i.org_id AND o.order_id = i.order_id
			 WHERE i.org_id = $1 AND ${DATE_FILTER}
			 GROUP BY 1 ORDER BY 1`,
			[orgId, params.from ?? null, params.to ?? null],
		);
		return rows.map((row) => ({ month: text(row.month), revenue: round2(num(row.revenue)), orders: int(row.orders) }));
	},
	revenue_by_category: async (client, orgId, params) => {
		const { rows } = await client.query(
			`SELECT c.name AS category,
			        sum(i.quantity * i.unit_price)::float8 AS revenue,
			        sum(i.quantity)::int AS units
			 FROM order_items i
			 JOIN orders o ON o.org_id = i.org_id AND o.order_id = i.order_id
			 JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id
			 JOIN categories c ON c.org_id = i.org_id AND c.category_id = p.category_id
			 WHERE i.org_id = $1 AND ${DATE_FILTER}
			 GROUP BY 1 ORDER BY revenue DESC, category ASC LIMIT $4`,
			[orgId, params.from ?? null, params.to ?? null, params.limit],
		);
		return rows.map((row) => ({ category: text(row.category), revenue: round2(num(row.revenue)), units: int(row.units) }));
	},
	top_products: async (client, orgId, params) => {
		const { rows } = await client.query(
			`SELECT p.name AS product,
			        sum(i.quantity)::int AS units,
			        sum(i.quantity * i.unit_price)::float8 AS revenue
			 FROM order_items i
			 JOIN orders o ON o.org_id = i.org_id AND o.order_id = i.order_id
			 JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id
			 WHERE i.org_id = $1 AND ${DATE_FILTER}
			 GROUP BY 1 ORDER BY revenue DESC, product ASC LIMIT $4`,
			[orgId, params.from ?? null, params.to ?? null, params.limit],
		);
		return rows.map((row) => ({ product: text(row.product), units: int(row.units), revenue: round2(num(row.revenue)) }));
	},
	best_customers: async (client, orgId, params) => {
		const { rows } = await client.query(
			`SELECT c.name AS customer, c.email AS email,
			        sum(i.quantity * i.unit_price)::float8 AS revenue,
			        count(DISTINCT o.order_id)::int AS orders
			 FROM order_items i
			 JOIN orders o ON o.org_id = i.org_id AND o.order_id = i.order_id
			 JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
			 WHERE i.org_id = $1 AND ${DATE_FILTER}
			 GROUP BY 1, 2 ORDER BY revenue DESC, customer ASC LIMIT $4`,
			[orgId, params.from ?? null, params.to ?? null, params.limit],
		);
		return rows.map((row) => ({
			customer: text(row.customer),
			email: text(row.email),
			revenue: round2(num(row.revenue)),
			orders: int(row.orders),
		}));
	},
	average_order_value: async (client, orgId, params) => {
		const { rows } = await client.query(
			`SELECT COALESCE(sum(i.quantity * i.unit_price), 0)::float8 AS total_revenue,
			        count(DISTINCT o.order_id)::int AS orders
			 FROM order_items i
			 JOIN orders o ON o.org_id = i.org_id AND o.order_id = i.order_id
			 WHERE i.org_id = $1 AND ${DATE_FILTER}`,
			[orgId, params.from ?? null, params.to ?? null],
		);
		return rows.map((row) => {
			const total = round2(num(row.total_revenue));
			const orders = int(row.orders);
			return {
				total_revenue: total,
				orders,
				average_order_value: orders === 0 ? 0 : round2(total / orders),
			};
		});
	},
	revenue_by_city: async (client, orgId, params) => {
		const { rows } = await client.query(
			`SELECT c.city AS city,
			        sum(i.quantity * i.unit_price)::float8 AS revenue,
			        count(DISTINCT c.customer_id)::int AS customers
			 FROM order_items i
			 JOIN orders o ON o.org_id = i.org_id AND o.order_id = i.order_id
			 JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
			 WHERE i.org_id = $1 AND ${DATE_FILTER}
			 GROUP BY 1 ORDER BY revenue DESC, city ASC LIMIT $4`,
			[orgId, params.from ?? null, params.to ?? null, params.limit],
		);
		return rows.map((row) => ({ city: text(row.city), revenue: round2(num(row.revenue)), customers: int(row.customers) }));
	},
	orders_by_customer: async (client, orgId, params) => {
		const { rows } = await client.query(
			`SELECT c.name AS customer, c.email AS email,
			        count(DISTINCT o.order_id)::int AS orders,
			        sum(i.quantity * i.unit_price)::float8 AS total_spent
			 FROM order_items i
			 JOIN orders o ON o.org_id = i.org_id AND o.order_id = i.order_id
			 JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
			 WHERE i.org_id = $1 AND ${DATE_FILTER}
			 GROUP BY 1, 2 ORDER BY orders DESC, total_spent DESC, customer ASC LIMIT $4`,
			[orgId, params.from ?? null, params.to ?? null, params.limit],
		);
		return rows.map((row) => ({
			customer: text(row.customer),
			email: text(row.email),
			orders: int(row.orders),
			total_spent: round2(num(row.total_spent)),
		}));
	},
	repeat_customers: async (client, orgId, params) => {
		const { rows } = await client.query(
			`WITH per_customer AS (
				SELECT c.customer_id, c.name, c.email,
				       count(DISTINCT o.order_id)::int AS orders,
				       sum(i.quantity * i.unit_price)::float8 AS total_spent
				FROM order_items i
				JOIN orders o ON o.org_id = i.org_id AND o.order_id = i.order_id
				JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
				WHERE i.org_id = $1 AND ${DATE_FILTER}
				GROUP BY 1, 2, 3
			)
			 SELECT name AS customer, email, orders, total_spent
			 FROM per_customer WHERE orders > 1
			 ORDER BY orders DESC, total_spent DESC, customer ASC LIMIT $4`,
			[orgId, params.from ?? null, params.to ?? null, params.limit],
		);
		return rows.map((row) => ({
			customer: text(row.customer),
			email: text(row.email),
			orders: int(row.orders),
			total_spent: round2(num(row.total_spent)),
		}));
	},
	units_sold_by_product: async (client, orgId, params) => {
		const { rows } = await client.query(
			`SELECT p.name AS product,
			        sum(i.quantity)::int AS units,
			        sum(i.quantity * i.unit_price)::float8 AS revenue
			 FROM order_items i
			 JOIN orders o ON o.org_id = i.org_id AND o.order_id = i.order_id
			 JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id
			 WHERE i.org_id = $1 AND ${DATE_FILTER}
			 GROUP BY 1 ORDER BY units DESC, revenue DESC, product ASC LIMIT $4`,
			[orgId, params.from ?? null, params.to ?? null, params.limit],
		);
		return rows.map((row) => ({ product: text(row.product), units: int(row.units), revenue: round2(num(row.revenue)) }));
	},
	largest_orders: async (client, orgId, params) => {
		const { rows } = await client.query(
			`SELECT o.order_ref AS order_ref, o.order_date AS order_date,
			        c.name AS customer, c.email AS email,
			        sum(i.quantity * i.unit_price)::float8 AS order_total
			 FROM order_items i
			 JOIN orders o ON o.org_id = i.org_id AND o.order_id = i.order_id
			 JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
			 WHERE i.org_id = $1 AND ${DATE_FILTER}
			 GROUP BY 1, 2, 3, 4 ORDER BY order_total DESC, order_ref ASC LIMIT $4`,
			[orgId, params.from ?? null, params.to ?? null, params.limit],
		);
		return rows.map((row) => ({
			order_ref: text(row.order_ref),
			order_date: dateText(row.order_date),
			customer: text(row.customer),
			email: text(row.email),
			order_total: round2(num(row.order_total)),
		}));
	},
};

export async function answerBusinessQuestion(
	client: Client,
	orgId: string,
	question: BusinessQuestion,
	params: BusinessParams = {},
): Promise<SalesRow[]> {
	const limit = Math.min(50, Math.max(1, Math.trunc(params.limit ?? 10)));
	return NORMALIZED_QUERIES[question](client, orgId, { ...params, limit });
}

export interface SchemaTable {
	schema: string;
	name: string;
	columns: Array<{ name: string; type: string; nullable: boolean; default: string | null }>;
	constraints: Array<{ name: string; type: string; definition: string }>;
}

const CONSTRAINT_TYPES: Record<string, string> = {
	p: "PRIMARY KEY",
	u: "UNIQUE",
	f: "FOREIGN KEY",
	c: "CHECK",
};

/** Tables, columns and keys from the catalogs — shape only, never sample data. */
export async function describeSchema(client: Client, scope: SchemaScope): Promise<SchemaTable[]> {
	const schemas = scope === "all" ? ["public", "staging"] : scope === "normalized" ? ["public"] : ["staging"];

	const { rows: tableRows } = await client.query(
		`SELECT table_schema, table_name FROM information_schema.tables
		 WHERE table_schema = ANY($1) AND table_type = 'BASE TABLE'
		 ORDER BY table_schema, table_name`,
		[schemas],
	);
	const { rows: columnRows } = await client.query(
		`SELECT table_schema, table_name, column_name, data_type, is_nullable, column_default
		 FROM information_schema.columns
		 WHERE table_schema = ANY($1)
		 ORDER BY table_schema, table_name, ordinal_position`,
		[schemas],
	);
	const { rows: constraintRows } = await client.query(
		`SELECT n.nspname AS table_schema, c.relname AS table_name,
		        con.conname AS constraint_name, con.contype AS constraint_type,
		        pg_get_constraintdef(con.oid) AS definition
		 FROM pg_constraint con
		 JOIN pg_class c ON c.oid = con.conrelid
		 JOIN pg_namespace n ON n.oid = c.relnamespace
		 WHERE n.nspname = ANY($1)
		 ORDER BY c.relname, con.contype, con.conname`,
		[schemas],
	);

	const tables = new Map<string, SchemaTable>();
	for (const row of tableRows) {
		const schema = text(row.table_schema);
		const name = text(row.table_name);
		tables.set(`${schema}.${name}`, { schema, name, columns: [], constraints: [] });
	}
	for (const row of columnRows) {
		const table = tables.get(`${text(row.table_schema)}.${text(row.table_name)}`);
		if (table) {
			table.columns.push({
				name: text(row.column_name),
				type: text(row.data_type),
				nullable: text(row.is_nullable) === "YES",
				default: row.column_default === null ? null : text(row.column_default),
			});
		}
	}
	for (const row of constraintRows) {
		const table = tables.get(`${text(row.table_schema)}.${text(row.table_name)}`);
		if (table) {
			table.constraints.push({
				name: text(row.constraint_name),
				type: CONSTRAINT_TYPES[text(row.constraint_type)] ?? text(row.constraint_type),
				definition: text(row.definition),
			});
		}
	}
	return [...tables.values()];
}

// --- compare_designs ------------------------------------------------------
// The flat side deliberately reads the spreadsheet naively: a multi-product
// cell is one "product" whose price is the first price in the cell, charged
// for the row's total quantity. That is the reading a spreadsheet user gets,
// and the difference from the normalized answer is the teaching point.

const FLAT_DATE_FILTER =
	"($2::date IS NULL OR f.order_date >= $2::date) AND ($3::date IS NULL OR f.order_date <= $3::date)";
const FLAT_FIRST_PRICE = "CAST(split_part(f.unit_prices, ';', 1) AS numeric)";

type FlatQuery = (
	client: Client,
	orgId: string,
	params: Required<Pick<BusinessParams, "limit">> & BusinessParams,
) => Promise<SalesRow[]>;

const FLAT_QUERIES: Record<CompareQuestion, FlatQuery> = {
	monthly_revenue: async (client, orgId, params) => {
		const { rows } = await client.query(
			`SELECT to_char(date_trunc('month', f.order_date), 'YYYY-MM') AS month,
			        sum(f.quantity * ${FLAT_FIRST_PRICE})::float8 AS revenue,
			        count(DISTINCT f.order_ref)::int AS orders
			 FROM staging.flat_sales f
			 WHERE f.org_id = $1 AND ${FLAT_DATE_FILTER}
			 GROUP BY 1 ORDER BY 1`,
			[orgId, params.from ?? null, params.to ?? null],
		);
		return rows.map((row) => ({ month: text(row.month), revenue: round2(num(row.revenue)), orders: int(row.orders) }));
	},
	top_products: async (client, orgId, params) => {
		const { rows } = await client.query(
			`SELECT f.product_names AS product,
			        sum(f.quantity)::int AS units,
			        sum(f.quantity * ${FLAT_FIRST_PRICE})::float8 AS revenue
			 FROM staging.flat_sales f
			 WHERE f.org_id = $1 AND ${FLAT_DATE_FILTER}
			 GROUP BY 1 ORDER BY revenue DESC, product ASC LIMIT $4`,
			[orgId, params.from ?? null, params.to ?? null, params.limit],
		);
		return rows.map((row) => ({ product: text(row.product), units: int(row.units), revenue: round2(num(row.revenue)) }));
	},
	best_customers: async (client, orgId, params) => {
		const { rows } = await client.query(
			`SELECT f.customer_name AS customer, f.customer_email AS email,
			        sum(f.quantity * ${FLAT_FIRST_PRICE})::float8 AS revenue,
			        count(DISTINCT f.order_ref)::int AS orders
			 FROM staging.flat_sales f
			 WHERE f.org_id = $1 AND ${FLAT_DATE_FILTER}
			 GROUP BY 1, 2 ORDER BY revenue DESC, customer ASC LIMIT $4`,
			[orgId, params.from ?? null, params.to ?? null, params.limit],
		);
		return rows.map((row) => ({
			customer: text(row.customer),
			email: text(row.email),
			revenue: round2(num(row.revenue)),
			orders: int(row.orders),
		}));
	},
	average_order_value: async (client, orgId, params) => {
		const { rows } = await client.query(
			`SELECT COALESCE(sum(f.quantity * ${FLAT_FIRST_PRICE}), 0)::float8 AS total_revenue,
			        count(DISTINCT f.order_ref)::int AS orders
			 FROM staging.flat_sales f
			 WHERE f.org_id = $1 AND ${FLAT_DATE_FILTER}`,
			[orgId, params.from ?? null, params.to ?? null],
		);
		return rows.map((row) => {
			const total = round2(num(row.total_revenue));
			const orders = int(row.orders);
			return { total_revenue: total, orders, average_order_value: orders === 0 ? 0 : round2(total / orders) };
		});
	},
	units_sold_by_product: async (client, orgId, params) => {
		const { rows } = await client.query(
			`SELECT f.product_names AS product,
			        sum(f.quantity)::int AS units,
			        sum(f.quantity * ${FLAT_FIRST_PRICE})::float8 AS revenue
			 FROM staging.flat_sales f
			 WHERE f.org_id = $1 AND ${FLAT_DATE_FILTER}
			 GROUP BY 1 ORDER BY units DESC, revenue DESC, product ASC LIMIT $4`,
			[orgId, params.from ?? null, params.to ?? null, params.limit],
		);
		return rows.map((row) => ({ product: text(row.product), units: int(row.units), revenue: round2(num(row.revenue)) }));
	},
};

export interface DesignComparison {
	question: CompareQuestion;
	normalized_rows: SalesRow[];
	flat_rows: SalesRow[];
	differences: {
		results_identical: boolean;
		normalized_total_revenue: number;
		flat_total_revenue: number;
		total_revenue_difference: number;
		normalized_line_count: number;
		flat_row_count: number;
	};
	anomalies: Array<{ type: string; count: number; detail: string }>;
}

export async function compareDesigns(
	client: Client,
	orgId: string,
	question: CompareQuestion,
	params: BusinessParams = {},
): Promise<DesignComparison> {
	const limit = Math.min(50, Math.max(1, Math.trunc(params.limit ?? 10)));
	const fullParams = { ...params, limit };
	const [normalizedRows, flatRows] = await Promise.all([
		answerBusinessQuestion(client, orgId, question, fullParams),
		FLAT_QUERIES[question](client, orgId, fullParams),
	]);

	const { rows: totalRows } = await client.query(
		`SELECT
			(SELECT COALESCE(sum(i.quantity * i.unit_price), 0)::float8 FROM order_items i
			  JOIN orders o ON o.org_id = i.org_id AND o.order_id = i.order_id
			  WHERE i.org_id = $1 AND ${DATE_FILTER}) AS normalized_total,
			(SELECT COALESCE(sum(f.quantity * ${FLAT_FIRST_PRICE}), 0)::float8 FROM staging.flat_sales f
			  WHERE f.org_id = $1 AND ${FLAT_DATE_FILTER}) AS flat_total,
			(SELECT count(*)::int FROM order_items i
			  JOIN orders o ON o.org_id = i.org_id AND o.order_id = i.order_id
			  WHERE i.org_id = $1 AND ${DATE_FILTER}) AS normalized_lines,
			(SELECT count(*)::int FROM staging.flat_sales f
			  WHERE f.org_id = $1 AND ${FLAT_DATE_FILTER}) AS flat_rows`,
		[orgId, params.from ?? null, params.to ?? null],
	);
	const totals = totalRows[0] ?? {};
	const normalizedTotal = round2(num(totals.normalized_total));
	const flatTotal = round2(num(totals.flat_total));

	const { rows: anomalyRows } = await client.query(
		`SELECT
			(SELECT count(*)::int FROM staging.flat_sales WHERE org_id = $1 AND product_names LIKE '%;%') AS multi_product_cells,
			(SELECT count(*)::int FROM (
				SELECT customer_email FROM staging.flat_sales WHERE org_id = $1
				GROUP BY customer_email HAVING count(DISTINCT customer_city) > 1
			) AS multi_city) AS emails_with_multiple_cities,
			(SELECT count(*)::int FROM (
				SELECT product_names FROM staging.flat_sales WHERE org_id = $1
				GROUP BY product_names HAVING count(DISTINCT category_names) > 1
			) AS multi_category) AS products_with_multiple_categories`,
		[orgId],
	);
	const anomalyValues = anomalyRows[0] ?? {};
	const anomalies = [
		{
			type: "multiple_products_in_one_cell",
			count: int(anomalyValues.multi_product_cells),
			detail:
				"Flat rows whose product_names cell holds several semicolon-separated products; the flat side can only read the first price, the normalized side exploded each product onto its own line.",
		},
		{
			type: "customer_email_with_multiple_cities",
			count: int(anomalyValues.emails_with_multiple_cities),
			detail:
				"Customer emails stated with more than one city in the flat rows; normalized customers store one canonical city per customer.",
		},
		{
			type: "product_with_multiple_categories",
			count: int(anomalyValues.products_with_multiple_categories),
			detail:
				"Exact product names stated with more than one category in the flat rows; normalized products store one category per product.",
		},
	];

	return {
		question,
		normalized_rows: normalizedRows,
		flat_rows: flatRows,
		differences: {
			results_identical: JSON.stringify(normalizedRows) === JSON.stringify(flatRows),
			normalized_total_revenue: normalizedTotal,
			flat_total_revenue: flatTotal,
			total_revenue_difference: round2(normalizedTotal - flatTotal),
			normalized_line_count: int(totals.normalized_lines),
			flat_row_count: int(totals.flat_rows),
		},
		anomalies,
	};
}
