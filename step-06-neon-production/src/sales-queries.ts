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

// --- list_orders: paginated list with filters ------------------------------

const MAX_PAGE_SIZE = 100;
const DEFAULT_PAGE_SIZE = 20;

export interface OrderRow {
	order_id: number;
	order_ref: string;
	order_date: string;
	customer_name: string;
	customer_email: string;
	order_total: number;
	item_count: number;
}

export interface ListOrdersOutput {
	orders: OrderRow[];
	next_cursor: string | null;
	count: number;
	has_more: boolean;
}

export interface ListOrdersParams {
	from?: string;
	to?: string;
	customer_id?: string;
	product_id?: string;
	limit?: number;
	cursor?: string;
}

function encodeCursor(orderId: number): string {
	return Buffer.from(JSON.stringify({ order_id: orderId })).toString("base64url");
}

function decodeCursor(cursor: string): { order_id: number } {
	return JSON.parse(Buffer.from(cursor, "base64url").toString("utf8")) as { order_id: number };
}

/**
 * One page of orders for `orgId`, newest first, with cursor pagination.
 *
 * Every query is scoped by org_id = $1. Filters (date range, customer,
 * product) are bound parameters, never interpolated. The product filter uses
 * EXISTS so it does not disturb the GROUP BY on the order header.
 *
 * Fetches limit + 1 rows to detect a next page; returns at most `limit`.
 */
export async function listOrders(
	client: Client,
	orgId: string,
	params: ListOrdersParams = {},
): Promise<ListOrdersOutput> {
	const limit = Math.min(MAX_PAGE_SIZE, Math.max(1, Math.trunc(params.limit ?? DEFAULT_PAGE_SIZE)));
	const fetchLimit = limit + 1;

	const cursorOrderId = params.cursor ? decodeCursor(params.cursor).order_id : null;

	const { rows } = await client.query(
		`SELECT o.order_id,
		        o.order_ref,
		        o.order_date,
		        c.name AS customer_name,
		        c.email AS customer_email,
		        COALESCE(sum(i.quantity * i.unit_price), 0)::float8 AS order_total,
		        count(i.product_id)::int AS item_count
		 FROM orders o
		 JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id
		 LEFT JOIN order_items i ON i.org_id = o.org_id AND i.order_id = o.order_id
		 WHERE o.org_id = $1
		   AND ($2::date IS NULL OR o.order_date >= $2::date)
		   AND ($3::date IS NULL OR o.order_date <= $3::date)
		   AND ($4::text IS NULL OR o.customer_id = $4::text::bigint)
		   AND ($5::text IS NULL OR EXISTS (
			 SELECT 1 FROM order_items oi
			 WHERE oi.org_id = o.org_id AND oi.order_id = o.order_id AND oi.product_id = $5::text::bigint
		   ))
		   AND ($6::bigint IS NULL OR o.order_id < $6::bigint)
		 GROUP BY o.order_id, o.order_ref, o.order_date, c.name, c.email
		 ORDER BY o.order_id DESC
		 LIMIT $7`,
		[
			orgId,
			params.from ?? null,
			params.to ?? null,
			params.customer_id ?? null,
			params.product_id ?? null,
			cursorOrderId ?? null,
			fetchLimit,
		],
	);

	const hasMore = rows.length > limit;
	const pageRows = hasMore ? rows.slice(0, limit) : rows;
	const nextCursor = hasMore ? encodeCursor(pageRows[pageRows.length - 1].order_id) : null;

	return {
		orders: pageRows.map((row) => ({
			order_id: int(row.order_id),
			order_ref: text(row.order_ref),
			order_date: dateText(row.order_date) as string,
			customer_name: text(row.customer_name),
			customer_email: text(row.customer_email),
			order_total: round2(num(row.order_total)),
			item_count: int(row.item_count),
		})),
		next_cursor: nextCursor,
		count: pageRows.length,
		has_more: hasMore,
	};
}

// --- get_sales_summary: bounded totals by group ----------------------------

export type SummaryGroupBy = "month" | "product" | "customer";

export interface SummaryRow {
	group: string;
	revenue: number;
	orders: number;
	units: number;
}

export interface GetSalesSummaryOutput {
	group_by: SummaryGroupBy;
	from: string | null;
	to: string | null;
	rows: SummaryRow[];
	total_revenue: number;
	total_orders: number;
	total_units: number;
}

export async function getSalesSummary(
	client: Client,
	orgId: string,
	groupBy: SummaryGroupBy,
	params: { from?: string; to?: string } = {},
): Promise<GetSalesSummaryOutput> {
	const groupExpr =
		groupBy === "month"
			? "to_char(date_trunc('month', o.order_date), 'YYYY-MM')"
			: groupBy === "product"
				? "p.name"
				: "c.name";

	const { rows } = await client.query(
		`SELECT ${groupExpr} AS group_key,
		        COALESCE(sum(i.quantity * i.unit_price), 0)::float8 AS revenue,
		        count(DISTINCT o.order_id)::int AS orders,
		        COALESCE(sum(i.quantity), 0)::int AS units
		 FROM order_items i
		 JOIN orders o ON o.org_id = i.org_id AND o.order_id = i.order_id
		 ${
			 groupBy === "product"
				 ? "JOIN products p ON p.org_id = i.org_id AND p.product_id = i.product_id"
				 : groupBy === "customer"
					 ? "JOIN customers c ON c.org_id = o.org_id AND c.customer_id = o.customer_id"
					 : ""
		 }
		 WHERE i.org_id = $1
		   AND ($2::date IS NULL OR o.order_date >= $2::date)
		   AND ($3::date IS NULL OR o.order_date <= $3::date)
		 GROUP BY 1
		 ORDER BY revenue DESC, group_key ASC
		 LIMIT 100`,
		[orgId, params.from ?? null, params.to ?? null],
	);

	const rowsOut: SummaryRow[] = [];
	let totalRevenue = 0;
	let totalOrders = 0;
	let totalUnits = 0;
	for (const row of rows) {
		const revenue = round2(num(row.revenue));
		const orders = int(row.orders);
		const units = int(row.units);
		totalRevenue += revenue;
		totalOrders += orders;
		totalUnits += units;
		rowsOut.push({
			group: text(row.group_key),
			revenue,
			orders,
			units,
		});
	}

	return {
		group_by: groupBy,
		from: params.from ?? null,
		to: params.to ?? null,
		rows: rowsOut,
		total_revenue: round2(totalRevenue),
		total_orders: totalOrders,
		total_units: totalUnits,
	};
}

// --- create_order: transactional write -------------------------------------

export interface OrderItemInput {
	product_id: string;
	quantity: number;
}

export interface CreateOrderInput {
	order_date: string;
	customer_id: string;
	items: OrderItemInput[];
}

export interface CreateOrderOutput {
	order_id: number;
	order_ref: string;
	order_date: string;
	customer_id: number;
	item_count: number;
	order_total: number;
}

const ORDER_REF_PREFIX = "ORD";

/**
 * Insert an order header and its order_items in ONE transaction, scoped to
 * `orgId`. Copies each product's current_price into unit_price at sale time
 * (see the deliberate 3NF exception in 0004). Validates that the customer
 * and every product belong to the caller's company before writing anything.
 * All writes succeed or none are saved.
 */
export async function createOrder(
	client: Client,
	orgId: string,
	input: CreateOrderInput,
): Promise<CreateOrderOutput> {
	if (!input.items || input.items.length === 0) {
		throw new Error("create_order requires at least one order item.");
	}

	// Validate the customer belongs to this company.
	const { rows: customerRows } = await client.query(
		"SELECT customer_id FROM customers WHERE org_id = $1 AND customer_id = $2::text::bigint LIMIT 1",
		[orgId, input.customer_id],
	);
	if (customerRows.length === 0) {
		throw new Error(`Customer ${input.customer_id} is not in your company.`);
	}
	const customerId = int(customerRows[0].customer_id);

	// Validate every product belongs to this company and quantity > 0.
	// Fetch all products for the org and check membership in JS: this avoids
	// array-cast type issues and works correctly under FORCED RLS.
	const { rows: productRows } = await client.query(
		"SELECT product_id, current_price FROM products WHERE org_id = $1",
		[orgId],
	);
	const priceByProduct = new Map<string, number>();
	for (const row of productRows) {
		priceByProduct.set(String(row.product_id), num(row.current_price));
	}
	if (productRows.length === 0 || input.items.some((item) => !priceByProduct.has(item.product_id))) {
		throw new Error("One or more products are not in your company.");
	}
	for (const item of input.items) {
		if (!Number.isInteger(item.quantity) || item.quantity <= 0) {
			throw new Error(`Quantity for product ${item.product_id} must be a whole number greater than 0.`);
		}
	}

	// Insert the order header with a unique order_ref.
	const orderRef = `${ORDER_REF_PREFIX}-${crypto.randomUUID().slice(0, 12)}`;
	const { rows: orderRows } = await client.query(
		`INSERT INTO orders (org_id, order_ref, order_date, customer_id)
		 VALUES ($1, $2, $3::date, $4)
		 RETURNING order_id, order_ref, order_date`,
		[orgId, orderRef, input.order_date, customerId],
	);
	const orderId = int(orderRows[0].order_id);
	const orderDate = dateText(orderRows[0].order_date);

	// Insert each order line, copying the current product price.
	let orderTotal = 0;
	for (const item of input.items) {
		const unitPrice = priceByProduct.get(item.product_id)!;
		await client.query(
			`INSERT INTO order_items (org_id, order_id, product_id, quantity, unit_price)
			 VALUES ($1, $2, $3::text::bigint, $4, $5)`,
			[orgId, orderId, item.product_id, item.quantity, unitPrice],
		);
		orderTotal += unitPrice * item.quantity;
	}

	return {
		order_id: orderId,
		order_ref: text(orderRows[0].order_ref),
		order_date: orderDate as string,
		customer_id: customerId,
		item_count: input.items.length,
		order_total: round2(orderTotal),
	};
}
