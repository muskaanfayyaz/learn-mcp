import { requireMcpAuth } from "@better-auth/mcp";
import {
	oauthProviderAuthServerMetadata,
	oauthProviderOpenIdConfigMetadata,
} from "@better-auth/oauth-provider";
import { type McpRequestContext, McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { readFileSync } from "node:fs";
import { z } from "zod";
import { createAuth } from "./auth.ts";
import { renderConsentPage, renderSelectOrganizationPage, renderSignInPage, renderAcceptInvitationPage } from "./auth-pages.ts";
import { forTenant, getTenantConnectionString, withDbClient } from "./db.ts";
import {
	getCompanySettings,
	updateCompanySettings,
	type CompanySettings,
} from "./settings.ts";
import {
	buildMcpAuthInfo,
	getTenant,
	resolveTenant,
	type TenantContext,
} from "./tenant.ts";
import { embed, embeddingModel } from "./embeddings.ts";
import {
	answerBusinessQuestion,
	BUSINESS_QUESTIONS,
	COMPARE_QUESTIONS,
	compareDesigns,
	createOrder,
	type CreateOrderInput,
	getSalesSummary,
	type GetSalesSummaryOutput,
	type ListOrdersOutput,
	listOrders,
	type OrderRow,
	type SummaryGroupBy,
	describeSchema,
	SCHEMA_SCOPES,
	type SalesRow,
} from "./sales-queries.ts";

const DateParamSchema = z
	.string()
	.regex(/^\d{4}-\d{2}-\d{2}$/, "Use a YYYY-MM-DD date such as '2025-01-01'.")
	.describe("Inclusive start/end order date filter in YYYY-MM-DD form. Omit for all dates.");

const LimitParamSchema = z
	.number()
	.int("Limit must be a whole number between 1 and 50.")
	.min(1, "Limit must be at least 1.")
	.max(50, "Limit cannot exceed 50.")
	.optional()
	.describe("Maximum rows to return (1 to 50, defaults to 10).");

const DescribeSchemaInputSchema = z.object({
	scope: z
		.enum(SCHEMA_SCOPES)
		.optional()
		.describe(
			"Which tables to describe: 'normalized' (customers, categories, products, orders, order_items), 'staging' (the flat and intermediate tables), or 'all' (both, the default).",
		),
});

const DescribeSchemaOutputSchema = z.object({
	scope: z.string().describe("Scope that was described."),
	count: z.number().int().describe("Number of tables returned."),
	tables: z
		.array(
			z.object({
				schema: z.string().describe("Postgres schema ('public' or 'staging')."),
				name: z.string().describe("Table name."),
				columns: z.array(
					z.object({
						name: z.string(),
						type: z.string(),
						nullable: z.boolean(),
						default: z.string().nullable(),
					}),
				),
				constraints: z.array(
					z.object({
						name: z.string(),
						type: z.string().describe("PRIMARY KEY, UNIQUE, FOREIGN KEY, or CHECK."),
						definition: z.string(),
					}),
				),
			}),
		)
		.describe("Tables with their columns and keys. No sample data rows are included."),
});

const AnswerBusinessQuestionInputSchema = z
	.object({
		question: z
			.enum(BUSINESS_QUESTIONS)
			.describe(
				"Named business question to run against this company's normalized sales tables: 'monthly_revenue' (revenue per month), 'revenue_by_category', 'top_products' (by revenue), 'best_customers' (by revenue), 'average_order_value', 'revenue_by_city', 'orders_by_customer', 'repeat_customers' (more than one order), 'units_sold_by_product', or 'largest_orders'. SQL is never accepted; the server maps the name to a fixed parameterized query.",
			),
		from: DateParamSchema,
		to: DateParamSchema,
		limit: LimitParamSchema,
	})
	.superRefine((value, ctx) => {
		if (value.from && value.to && value.from > value.to) {
			ctx.addIssue({
				code: "custom",
				message: "'from' must be on or before 'to'. Swap the dates or omit one.",
				path: ["from"],
			});
		}
	});

const SalesRowSchema = z.record(
	z.string(),
	z.union([z.string(), z.number(), z.null()]),
);

const AnswerBusinessQuestionOutputSchema = z.object({
	question: z.string().describe("The named question that was run."),
	count: z.number().int().describe("Number of rows returned."),
	rows: z.array(SalesRowSchema).describe("Result rows; numbers are JSON numbers."),
});

const CompareDesignsInputSchema = z
	.object({
		question: z
			.enum(COMPARE_QUESTIONS)
			.describe(
				"Question to run on both designs: 'monthly_revenue', 'top_products', 'best_customers', 'average_order_value', or 'units_sold_by_product'.",
			),
		from: DateParamSchema,
		to: DateParamSchema,
		limit: LimitParamSchema,
	})
	.superRefine((value, ctx) => {
		if (value.from && value.to && value.from > value.to) {
			ctx.addIssue({
				code: "custom",
				message: "'from' must be on or before 'to'. Swap the dates or omit one.",
				path: ["from"],
			});
		}
	});

const CompareDesignsOutputSchema = z.object({
	question: z.string().describe("The named question that was compared."),
	normalized_rows: z.array(SalesRowSchema).describe("Rows from the normalized tables."),
	flat_rows: z
		.array(SalesRowSchema)
		.describe("Rows from staging.flat_sales read naively (first price in a multi-product cell)."),
	differences: z.object({
		results_identical: z.boolean(),
		normalized_total_revenue: z.number(),
		flat_total_revenue: z.number(),
		total_revenue_difference: z.number().describe("Normalized total minus flat total."),
		normalized_line_count: z.number().int(),
		flat_row_count: z.number().int(),
	}),
	anomalies: z.array(
		z.object({
			type: z.string(),
			count: z.number().int(),
			detail: z.string(),
		}),
	),
});

const ListCompanyMembersInputSchema = z.object({});

const CompanyMemberSchema = z.object({
	userId: z.string().describe("Member's user ID."),
	name: z.string().describe("Member's display name."),
	email: z.string().describe("Member's email address."),
	role: z.string().describe("Current role inside the company ('admin' or 'member')."),
	joinedAt: z.string().describe("ISO-8601 timestamp when the member joined."),
});

const ListCompanyMembersOutputSchema = z.object({
	companyId: z.string().describe("Verified company (organization) ID from the token."),
	members: z.array(CompanyMemberSchema).describe("Members of the caller's company."),
	count: z.number().int().describe("Number of members in the company."),
});

const ListMyCompaniesOutputSchema = z.object({
	companyId: z.string().describe("The company the token speaks for (chosen at connect time)."),
	companies: z
		.array(
			z.object({
				organizationId: z.string(),
				name: z.string(),
				role: z.string(),
			}),
		)
		.describe("All companies the signed-in user belongs to."),
	count: z.number().int().describe("Number of companies the user belongs to."),
});

const CompanySettingsSchema = z.object({
	currency: z.string().describe("ISO-4217 currency code, e.g. USD."),
	fiscalYearStart: z.string().describe("Fiscal year start as MM-DD, e.g. 01-01."),
	salesThreshold: z.number().describe("Sales threshold (in the currency)."),
});

const GetCompanySettingsOutputSchema = z.object({
	companyId: z.string().describe("Verified company (organization) ID from the token."),
	settings: CompanySettingsSchema,
});

const UpdateCompanySettingsInputSchema = z
	.object({
		currency: z.string().regex(/^[A-Z]{3}$/).optional().describe("ISO-4217 currency code (3 letters), e.g. USD."),
		fiscalYearStart: z
			.string()
			.regex(/^(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])$/)
			.optional()
			.describe("Fiscal year start as MM-DD, e.g. 01-01."),
		salesThreshold: z
			.number()
			.min(0)
			.optional()
			.describe("Sales threshold in the company currency (must be >= 0)."),
	})
	.refine(
		(value) => value.currency || value.fiscalYearStart || value.salesThreshold !== undefined,
		"Provide at least one setting to update.",
	);

const UpdateCompanySettingsOutputSchema = z.object({
	companyId: z.string().describe("Verified company (organization) ID from the token."),
	settings: CompanySettingsSchema,
});

const InviteMemberInputSchema = z.object({
	email: z.string().email().describe("Email of the person to invite to this company."),
	role: z.enum(["admin", "member"]).optional().describe("Role to grant (default 'member')."),
});

const InviteMemberOutputSchema = z.object({
	companyId: z.string().describe("Verified company (organization) ID from the token."),
	invitationId: z.string().describe("ID of the created invitation."),
	email: z.string().describe("Invited email."),
	role: z.string().describe("Role granted."),
	status: z.string().describe("Invitation status (pending)."),
	note: z.string().describe("How the invitee accepts (signed-in page, email match)."),
});

const RemoveMemberInputSchema = z.object({
	userId: z.string().describe("User ID of the member to remove from this company."),
});

const RemoveMemberOutputSchema = z.object({
	companyId: z.string().describe("Verified company (organization) ID from the token."),
	removedUserId: z.string().describe("User ID that was removed."),
});

const OrderRowSchema = z.object({
	order_id: z.number().int(),
	order_ref: z.string(),
	order_date: z.string(),
	customer_name: z.string(),
	customer_email: z.string(),
	order_total: z.number(),
	item_count: z.number().int(),
});

const ListOrdersInputSchema = z.object({
	from: DateParamSchema,
	to: DateParamSchema,
	customer_id: z.string().optional().describe("Filter to orders for this customer (company-scoped)."),
	product_id: z.string().optional().describe("Filter to orders containing this product (company-scoped)."),
	limit: LimitParamSchema,
	cursor: z.string().optional().describe("Pagination cursor from a previous list_orders response (next_cursor)."),
});

const ListOrdersOutputSchema = z.object({
	orders: z.array(OrderRowSchema).describe("Orders on this page, newest first."),
	next_cursor: z.string().nullable().describe("Cursor to pass as `cursor` on the next page, or null when there are no more pages."),
	count: z.number().int().describe("Number of orders on this page."),
	has_more: z.boolean().describe("Whether more pages exist."),
});

const SummaryRowSchema = z.object({
	group: z.string(),
	revenue: z.number(),
	orders: z.number().int(),
	units: z.number().int(),
});

const GetSalesSummaryInputSchema = z.object({
	group_by: z
		.enum(["month", "product", "customer"])
		.describe("Group totals by 'month', 'product' or 'customer'."),
	from: DateParamSchema,
	to: DateParamSchema,
});

const GetSalesSummaryOutputSchema = z.object({
	group_by: z.string(),
	from: z.string().nullable(),
	to: z.string().nullable(),
	rows: z.array(SummaryRowSchema),
	total_revenue: z.number(),
	total_orders: z.number().int(),
	total_units: z.number().int(),
});

const CreateOrderItemInputSchema = z.object({
	product_id: z.string().describe("Product ID (company-scoped)."),
	quantity: z.number().int().min(1, "Quantity must be at least 1."),
});

const CreateOrderInputSchema = z.object({
	order_date: DateParamSchema,
	customer_id: z.string().describe("Customer ID (company-scoped)."),
	items: z.array(CreateOrderItemInputSchema).min(1, "At least one order item is required."),
});

const CreateOrderOutputSchema = z.object({
	order_id: z.number().int(),
	order_ref: z.string(),
	order_date: z.string(),
	customer_id: z.number().int(),
	item_count: z.number().int(),
	order_total: z.number(),
});

const SearchSalesPolicyInputSchema = z.object({
	question: z.string().min(1).max(500).describe("The policy question to search for, in the user's own words."),
	limit: z.number().int().min(1).max(3).optional().describe("Maximum passages to return (1 to 3, defaults to 3)."),
});

const PassageResultSchema = z.object({
	document: z.string().describe("Document title the passage came from."),
	file: z.string().describe("File path of the document."),
	line: z.number().int().describe("Line number of the passage."),
	content: z.string().describe("The passage text."),
	similarity: z.number().describe("Cosine similarity (0 to 1); higher means closer in meaning."),
});

const SearchSalesPolicyOutputSchema = z.object({
	passages: z.array(PassageResultSchema).describe("Passages returned, or empty when abstained."),
	abstained: z.boolean().describe("True when no passage reached the similarity threshold."),
	message: z.string().optional().describe("Present when abstained: tells the model to say the policies don't cover it."),
});

const FindProductsInputSchema = z.object({
	query: z.string().min(1).max(500).describe("What you are looking for, in the user's own words."),
	limit: z.number().int().min(1).max(10).optional().describe("Maximum products to return (1 to 10, defaults to 5)."),
});

const ProductResultSchema = z.object({
	productId: z.number().int().describe("Product ID."),
	name: z.string().describe("Product name."),
	description: z.string().describe("Product description."),
	similarity: z.number().describe("Cosine similarity (0 to 1); higher means closer in meaning."),
});

const FindProductsOutputSchema = z.object({
	products: z.array(ProductResultSchema).describe("Products closest in meaning to the query."),
});

const SIMILARITY_THRESHOLD = 0.5;

const AddPolicyDocumentInputSchema = z.object({
	documentId: z
		.string()
		.min(1)
		.max(200)
		.describe("Unique ID for the document within the company, e.g. 'discounts.md'."),
	title: z.string().min(1).max(200).describe("Human-readable title of the document."),
	file: z.string().min(1).max(500).describe("File path or reference for the document."),
	content: z
		.string()
		.min(1)
		.max(50000)
		.describe(
			"The document text. Each non-empty line becomes one passage (one rule); blank lines are skipped.",
		),
});

const AddPolicyDocumentOutputSchema = z.object({
	documentId: z.string().describe("The document ID that was stored."),
	passages: z.number().int().describe("Number of passages (rules) stored."),
	message: z.string().describe("Confirmation message."),
});

function toolError(message: string): {
	isError: true;
	content: [{ type: "text"; text: string }];
} {
	return {
		isError: true,
		content: [{ type: "text", text: message }],
	};
}

function salesRowsText(question: string, rows: SalesRow[]): string {
	if (rows.length === 0) {
		return `${question}: no rows for this company in the selected period.`;
	}
	const preview = rows.slice(0, 5).map((row) => `- ${JSON.stringify(row)}`).join("\n");
	const more = rows.length > 5 ? `\n…and ${rows.length - 5} more row(s) in structuredContent.` : "";
	return `${question}: ${rows.length} row(s).\n${preview}${more}`;
}

/**
 * Build a fresh McpServer instance for a single request.
 * Business data lives in Neon (via pg); D1 holds authentication only.
 * Sales tools are scoped to tenant.orgId from the verified token.
 */
function createServer(mcpCtx: McpRequestContext): McpServer {
	// Verified caller tenant context (orgId, userId, role, tier) is resolved
	// per request before createServer runs and exposed to handlers.
	const tenant: TenantContext = getTenant(mcpCtx);

	// Neon connection string. The tenant router picks the Hyperdrive for this
	// tenant's tier (shared or enterprise) and falls back to DATABASE_URL when a
	// Hyperdrive is not configured. Tools never see the tier or the Hyperdrive —
	// they only get this connection string, and RLS scopes every row by orgId.
	// Never a module-level singleton.
	const connectionString = getTenantConnectionString(env, tenant);

	const server = new McpServer({
		name: "learn-mcp-step-09",
		version: "0.1.0",
	});

	try {
		const ordersHtml = readFileSync(
			new URL("../dist/widgets/orders-table.html", import.meta.url),
			"utf8",
		);
		server.registerResource(
			"Orders Table",
			"ui://widgets/orders-table.html",
			{ mimeType: "text/html;profile=mcp-app" },
			async () => ({
				contents: [
					{
						uri: "ui://widgets/orders-table.html",
						mimeType: "text/html;profile=mcp-app",
						text: ordersHtml,
					},
				],
			}),
		);
		const salesHtml = readFileSync(
			new URL("../dist/widgets/sales-chart.html", import.meta.url),
			"utf8",
		);
		server.registerResource(
			"Sales Chart",
			"ui://widgets/sales-chart.html",
			{ mimeType: "text/html;profile=mcp-app" },
			async () => ({
				contents: [
					{
						uri: "ui://widgets/sales-chart.html",
						mimeType: "text/html;profile=mcp-app",
						text: salesHtml,
					},
				],
			}),
		);
		const orderFormHtml = readFileSync(
			new URL("../dist/widgets/order-form.html", import.meta.url),
			"utf8",
		);
		server.registerResource(
			"Order Form",
			"ui://widgets/order-form.html",
			{ mimeType: "text/html;profile=mcp-app" },
			async () => ({
				contents: [
					{
						uri: "ui://widgets/order-form.html",
						mimeType: "text/html;profile=mcp-app",
						text: orderFormHtml,
					},
				],
			}),
		);
	} catch {
		// Widget bundle not built yet; tool degrades to text.
	}

	server.registerTool(
		"describe_schema",
		{
			title: "Describe Schema",
			description:
				"Describe the Stockroom sales database scoped to the signed-in user's company context: tables, columns, primary/unique/foreign keys and checks, with no sample data rows. Use this first when a question is about what data exists, which tables or keys to use, or how the flat staging design differs from the normalized tables. Use answer_business_question for actual revenue or sales numbers instead.",
			inputSchema: DescribeSchemaInputSchema,
			outputSchema: DescribeSchemaOutputSchema,
			annotations: {
				readOnlyHint: true,
				destructiveHint: false,
				idempotentHint: true,
				openWorldHint: false,
			},
		},
		async ({ scope }) => {
			const effectiveScope = scope ?? "all";
			let tables;
			try {
				tables = await withDbClient(connectionString, (client) =>
					describeSchema(client, effectiveScope),
				);
			} catch {
				return toolError(
					"Could not read the schema from Neon right now. Retry describe_schema in a moment.",
				);
			}
			const output = { scope: effectiveScope, count: tables.length, tables };
			const text = [
				`Schema (${effectiveScope}): ${tables.length} table(s).`,
				...tables.map((t) => `- ${t.schema}.${t.name}: ${t.columns.length} column(s), ${t.constraints.length} constraint(s)`),
			].join("\n");
			return {
				content: [{ type: "text", text }],
				structuredContent: output,
			};
		},
	);

	server.registerTool(
		"answer_business_question",
		{
			title: "Answer Business Question",
			description:
				"Answer a named sales question for the signed-in user's company from the normalized Neon tables (customers, products, orders, order_items). Pick one question from the enum — monthly_revenue, revenue_by_category, top_products, best_customers, average_order_value, revenue_by_city, orders_by_customer, repeat_customers, units_sold_by_product, largest_orders — optionally filtered by from/to dates (YYYY-MM-DD). Use this for revenue, ranking, or customer questions about real numbers. Use compare_designs instead when the user asks how the flat spreadsheet design differs from the normalized one. SQL is never accepted; each question is a fixed parameterized query scoped to the caller's company.",
			inputSchema: AnswerBusinessQuestionInputSchema,
			outputSchema: AnswerBusinessQuestionOutputSchema,
			annotations: {
				readOnlyHint: true,
				destructiveHint: false,
				idempotentHint: true,
				openWorldHint: false,
			},
		},
		async ({ question, from, to, limit }) => {
			let rows: SalesRow[];
			try {
				rows = await forTenant(connectionString, tenant.orgId, (client) =>
					answerBusinessQuestion(client, tenant.orgId, question, { from, to, limit }),
				);
			} catch {
				return toolError(
					"Could not run that sales question against Neon right now. Retry answer_business_question in a moment.",
				);
			}
			return {
				content: [{ type: "text", text: salesRowsText(question, rows) }],
				structuredContent: { question, count: rows.length, rows },
			};
		},
	);

	server.registerTool(
		"compare_designs",
		{
			title: "Compare Designs",
			description:
				"Run one named question against both database designs for the signed-in user's company — the normalized tables and the flat staging.flat_sales spreadsheet read naively — and report both result sets, the total-revenue and row-count differences, and the flat-table anomalies (multi-product cells, one email with several cities, one product with several categories). Use this when the user asks why normalization matters, whether the flat design gives different answers, or for anomaly examples. Use answer_business_question when only the correct normalized number is needed.",
			inputSchema: CompareDesignsInputSchema,
			outputSchema: CompareDesignsOutputSchema,
			annotations: {
				readOnlyHint: true,
				destructiveHint: false,
				idempotentHint: true,
				openWorldHint: false,
			},
		},
		async ({ question, from, to, limit }) => {
			let comparison;
			try {
				comparison = await forTenant(connectionString, tenant.orgId, (client) =>
					compareDesigns(client, tenant.orgId, question, { from, to, limit }),
				);
			} catch {
				return toolError(
					"Could not compare the designs against Neon right now. Retry compare_designs in a moment.",
				);
			}
			const d = comparison.differences;
			const anomalyLines = comparison.anomalies
				.filter((a) => a.count > 0)
				.map((a) => `- ${a.type}: ${a.count}`);
			const text = [
				`${question}: normalized revenue ${d.normalized_total_revenue} vs flat ${d.flat_total_revenue} (difference ${d.total_revenue_difference}); ${d.normalized_line_count} normalized lines vs ${d.flat_row_count} flat rows; results identical: ${d.results_identical}.`,
				...(anomalyLines.length > 0 ? ["Flat-table anomalies:", ...anomalyLines] : ["No flat-table anomalies found for this company."]),
			].join("\n");
			return {
				content: [{ type: "text", text }],
				structuredContent: comparison,
			};
		},
	);

	server.registerTool(
		"list_company_members",
		{
			title: "List Company Members",
			description:
				"Admin-only: list the members and roles in the signed-in user's current company (tenant). Returns a 403 Forbidden error for non-admin members.",
			inputSchema: ListCompanyMembersInputSchema,
			outputSchema: ListCompanyMembersOutputSchema,
			annotations: {
				readOnlyHint: true,
				destructiveHint: false,
				idempotentHint: true,
				openWorldHint: false,
			},
		},
		async () => {
			const roles = tenant.role
				.split(",")
				.map((entry) => entry.trim().toLowerCase())
				.filter(Boolean);
			if (!roles.includes("admin") && !roles.includes("owner")) {
				return toolError(
					`403 Forbidden: Only company admins can call list_company_members. Your current role is "${tenant.role}".`,
				);
			}

			const rows = await env.AUTH_DB.prepare(
				'SELECT m."userId", u."name", u."email", m."role", m."createdAt" FROM "member" m INNER JOIN "user" u ON u."id" = m."userId" WHERE m."organizationId" = ? ORDER BY m."createdAt" ASC',
			)
				.bind(tenant.orgId)
				.all<{
					userId: string;
					name: string;
					email: string;
					role: string;
					createdAt: string;
				}>();

			const members = (rows.results ?? []).map((row) => ({
				userId: row.userId,
				name: row.name,
				email: row.email,
				role: row.role,
				joinedAt: String(row.createdAt),
			}));

			const output = {
				companyId: tenant.orgId,
				members,
				count: members.length,
			};

			const text =
				members.length === 0
					? "No members found for this company."
					: [
							`Company ${tenant.orgId} has ${members.length} member(s):`,
							...members.map((m) => `- ${m.name} <${m.email}> (${m.role})`),
						].join("\n");

			return {
				content: [{ type: "text", text }],
				structuredContent: output,
			};
		},
	);

	server.registerTool(
		"list_my_companies",
		{
			title: "List My Companies",
			description:
				"List every company workspace the signed-in user belongs to, with the role they hold in each. The company the token speaks for is the one the user chose when they connected; this tool does NOT change it. To work in a different company, disconnect and reconnect and pick that company. Read-only.",
			inputSchema: z.object({}),
			outputSchema: ListMyCompaniesOutputSchema,
			annotations: {
				readOnlyHint: true,
				destructiveHint: false,
				idempotentHint: true,
				openWorldHint: false,
			},
		},
		async () => {
			const rows = await env.AUTH_DB.prepare(
				'SELECT m."organizationId" AS organizationId, o."name" AS name, m."role" AS role FROM "member" m INNER JOIN "organization" o ON o."id" = m."organizationId" WHERE m."userId" = ? ORDER BY o."name" ASC',
			)
				.bind(tenant.userId)
				.all<{ organizationId: string; name: string; role: string }>();

			const companies = (rows.results ?? []).map((row: { organizationId: string; name: string; role: string }) => ({
				organizationId: row.organizationId,
				name: row.name,
				role: row.role,
			}));

			const output = {
				companyId: tenant.orgId,
				companies,
				count: companies.length,
			};
			const text =
				companies.length === 0
					? "You are not a member of any company."
					: [
							`You belong to ${companies.length} company/workspace(s):`,
							...companies.map((c: { name: string; organizationId: string; role: string }) => `- ${c.name} (${c.organizationId}) — ${c.role}`),
							`The token speaks for ${tenant.orgId}. To work in a different company, disconnect and reconnect and choose that company (no tool changes the company a token speaks for).`,
						].join("\n");

			return {
				content: [{ type: "text", text }],
				structuredContent: output,
			};
		},
	);

	server.registerTool(
		"get_company_settings",
		{
			title: "Get Company Settings",
			description:
				"Read the signed-in user's company settings (currency, fiscal year start, sales threshold). Cached in Workers KV under org:<orgId>:settings; on a cache miss it reads the company's row from Neon inside a tenant-scoped transaction (RLS). Read-only.",
			inputSchema: z.object({}),
			outputSchema: GetCompanySettingsOutputSchema,
			annotations: {
				readOnlyHint: true,
				destructiveHint: false,
				idempotentHint: true,
				openWorldHint: false,
			},
		},
		async () => {
			try {
				const settings = await getCompanySettings(mcpCtx, env.SETTINGS_KV as never, connectionString);
				const output = {
					companyId: tenant.orgId,
					settings: {
						currency: settings.currency,
						fiscalYearStart: settings.fiscalYearStart,
						salesThreshold: settings.salesThreshold,
					},
				};
				return {
					content: [
						{
							type: "text",
							text: `Company ${tenant.orgId} settings: currency ${settings.currency}, fiscal year start ${settings.fiscalYearStart}, sales threshold $${settings.salesThreshold}.`,
						},
					],
					structuredContent: output,
				};
			} catch {
				return toolError(
					"Could not read company settings from Neon right now. Retry get_company_settings in a moment.",
				);
			}
		},
	);

	server.registerTool(
		"update_company_settings",
		{
			title: "Update Company Settings",
			description:
				"Admin-only: update the signed-in user's company settings (currency, fiscal year start, sales threshold). Writes the company's row to Neon inside a tenant-scoped transaction (RLS) and clears the KV cache so the next get reloads it. Returns a 403 Forbidden error for non-admin members.",
			inputSchema: UpdateCompanySettingsInputSchema,
			outputSchema: UpdateCompanySettingsOutputSchema,
			annotations: {
				readOnlyHint: false,
				destructiveHint: false,
				idempotentHint: false,
				openWorldHint: false,
			},
		},
		async ({ currency, fiscalYearStart, salesThreshold }) => {
			const roles = tenant.role.split(",").map((e) => e.trim().toLowerCase()).filter(Boolean);
			if (!roles.includes("admin") && !roles.includes("owner")) {
				return toolError(
					`403 Forbidden: Only company admins can call update_company_settings. Your current role is "${tenant.role}".`,
				);
			}
			try {
				const settings = await updateCompanySettings(
					mcpCtx,
					env.SETTINGS_KV as never,
					connectionString,
					{ currency, fiscalYearStart, salesThreshold },
				);
				const output = {
					companyId: tenant.orgId,
					settings: {
						currency: settings.currency,
						fiscalYearStart: settings.fiscalYearStart,
						salesThreshold: settings.salesThreshold,
					},
				};
				return {
					content: [
						{
							type: "text",
							text: `Updated company ${tenant.orgId} settings: currency ${settings.currency}, fiscal year start ${settings.fiscalYearStart}, sales threshold $${settings.salesThreshold}.`,
						},
					],
					structuredContent: output,
				};
			} catch {
				return toolError(
					"Could not update company settings in Neon right now. Retry update_company_settings in a moment.",
				);
			}
		},
	);

	server.registerTool(
		"invite_member",
		{
			title: "Invite Member",
			description:
				"Admin-only: invite a person to the signed-in user's company by email (role default 'member'). Writes a pending invitation in the company's Better Auth data (inside the tenant context). No email is sent: the invitee accepts on the server's signed-in accept-invitation page, and only a signed-in user whose verified email matches the invited email can accept. Returns a 403 Forbidden error for non-admin members.",
			inputSchema: InviteMemberInputSchema,
			outputSchema: InviteMemberOutputSchema,
			annotations: {
				readOnlyHint: false,
				destructiveHint: false,
				idempotentHint: false,
				openWorldHint: false,
			},
		},
		async ({ email, role }) => {
			const roles = tenant.role.split(",").map((e) => e.trim().toLowerCase()).filter(Boolean);
			if (!roles.includes("admin") && !roles.includes("owner")) {
				return toolError(
					`403 Forbidden: Only company admins can call invite_member. Your current role is "${tenant.role}".`,
				);
			}
			try {
				const invitationId = crypto.randomUUID();
				const expiresAt = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
				await env.AUTH_DB.prepare(
					'INSERT INTO "invitation" ("id", "organizationId", "email", "role", "status", "expiresAt", "createdAt", "inviterId") VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
				)
					.bind(
						invitationId,
						tenant.orgId,
						email.toLowerCase(),
						role ?? "member",
						"pending",
						expiresAt.toISOString(),
						new Date().toISOString(),
						tenant.userId,
					)
					.run();
				const output = {
					companyId: tenant.orgId,
					invitationId,
					email,
					role: role ?? "member",
					status: "pending",
					note: "No email is sent. The invitee must sign in on the server's accept-invitation page; only a signed-in user whose verified email matches this invitation can accept.",
				};
				return {
					content: [{ type: "text", text: `Invited ${email} to company ${tenant.orgId} as ${role ?? "member"} (invitation ${invitationId}). No email was sent; the invitee accepts on the signed-in page with a matching verified email.` }],
					structuredContent: output,
				};
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				return toolError(`Could not create the invitation: ${message}`);
			}
		},
	);

	server.registerTool(
		"remove_member",
		{
			title: "Remove Member",
			description:
				"Admin-only: remove a member from the signed-in user's company. Deletes the member row in the company's Better Auth data (inside the tenant context), so the removed person loses access on their next call. Cannot remove yourself or the last admin. Returns a 403 Forbidden error for non-admin members.",
			inputSchema: RemoveMemberInputSchema,
			outputSchema: RemoveMemberOutputSchema,
			annotations: {
				readOnlyHint: false,
				destructiveHint: true,
				idempotentHint: false,
				openWorldHint: false,
			},
		},
		async ({ userId }) => {
			const roles = tenant.role.split(",").map((e) => e.trim().toLowerCase()).filter(Boolean);
			if (!roles.includes("admin") && !roles.includes("owner")) {
				return toolError(
					`403 Forbidden: Only company admins can call remove_member. Your current role is "${tenant.role}".`,
				);
			}
			if (userId === tenant.userId) {
				return toolError("403 Forbidden: You cannot remove yourself.");
			}
			try {
				// Refuse to remove the last admin (keep the company usable).
				const target = await env.AUTH_DB.prepare(
					'SELECT "role" FROM "member" WHERE "organizationId" = ? AND "userId" = ?',
				)
					.bind(tenant.orgId, userId)
					.first<{ role: string }>();
				if (!target) {
					return toolError(`404 Not Found: user ${userId} is not a member of this company.`);
				}
				if ((target.role === "admin" || target.role === "owner") && roles.includes("admin") === false) {
					return toolError("403 Forbidden: Only an admin can remove another admin.");
				}
				if ((target.role === "admin" || target.role === "owner") && roles.includes("admin")) {
					const admins = await env.AUTH_DB.prepare(
						'SELECT count(*) AS n FROM "member" WHERE "organizationId" = ? AND ("role" = ? OR "role" = ?)',
					)
						.bind(tenant.orgId, "admin", "owner")
						.first<{ n: number }>();
					if ((admins?.n ?? 0) <= 1) {
						return toolError("403 Forbidden: Cannot remove the last admin of the company.");
					}
				}

				await env.AUTH_DB.prepare('DELETE FROM "member" WHERE "organizationId" = ? AND "userId" = ?')
					.bind(tenant.orgId, userId)
					.run();

				const output = {
					companyId: tenant.orgId,
					removedUserId: userId,
				};
				return {
					content: [{ type: "text", text: `Removed user ${userId} from company ${tenant.orgId}. They will lose access on their next call.` }],
					structuredContent: output,
				};
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				return toolError(`Could not remove the member: ${message}`);
			}
		},
	);

	server.registerTool(
		"list_orders",
		{
			title: "List Orders",
			description:
				"List the signed-in user's company orders, newest first, with cursor pagination and optional filters (from/to dates, customer, product). Returns a page of orders with totals and a next_cursor for the next page. Use this when the user wants to page through orders rather than a single aggregated number. Renders an interactive orders table widget.",
			inputSchema: ListOrdersInputSchema,
			outputSchema: ListOrdersOutputSchema,
			annotations: {
				readOnlyHint: true,
				destructiveHint: false,
				idempotentHint: true,
				openWorldHint: false,
			},
			_meta: { ui: { resourceUri: "ui://widgets/orders-table.html" } },
		},
		async ({ from, to, customer_id, product_id, limit, cursor }) => {
			let result: ListOrdersOutput;
			try {
				result = await forTenant(connectionString, tenant.orgId, (client) =>
					listOrders(client, tenant.orgId, { from, to, customer_id, product_id, limit, cursor }),
				);
			} catch {
				return toolError(
					"Could not list orders from Neon right now. Retry list_orders in a moment.",
				);
			}
			const text =
				result.orders.length === 0
					? "No orders found for this company matching the filters."
					: [
							`${result.count} order(s) on this page:${result.has_more ? " (more pages available)" : ""}`,
							...result.orders.map(
								(o) =>
									`- ${o.order_ref} (${o.order_date}): ${o.customer_name} <${o.customer_email}> — $${o.order_total} (${o.item_count} item(s))`,
							),
							result.next_cursor ? `\nNext cursor: ${result.next_cursor}` : "",
						].join("\n");
			return {
				content: [{ type: "text", text }],
				structuredContent: result,
			};
		},
	);

	server.registerTool(
		"get_sales_summary",
		{
			title: "Get Sales Summary",
			description:
				"Return bounded sales totals for the signed-in user's company, grouped by month, product or customer. Use this for a quick aggregate view instead of listing every order. Results are capped at 100 groups to fit the model's context. Renders a sales chart widget.",
			inputSchema: GetSalesSummaryInputSchema,
			outputSchema: GetSalesSummaryOutputSchema,
			annotations: {
				readOnlyHint: true,
				destructiveHint: false,
				idempotentHint: true,
				openWorldHint: false,
			},
			_meta: { ui: { resourceUri: "ui://widgets/sales-chart.html" } },
		},
		async ({ group_by, from, to }) => {
			let result: GetSalesSummaryOutput;
			try {
				result = await forTenant(connectionString, tenant.orgId, (client) =>
					getSalesSummary(client, tenant.orgId, group_by, { from, to }),
				);
			} catch {
				return toolError(
					"Could not read the sales summary from Neon right now. Retry get_sales_summary in a moment.",
				);
			}
			const text =
				result.rows.length === 0
					? "No sales data for this company in the selected period."
					: [
							`Sales summary for ${result.group_by} (${result.total_orders} order(s), $${result.total_revenue} total, ${result.total_units} unit(s)):`,
							...result.rows.map((r) => `- ${r.group}: $${r.revenue} (${r.orders} order(s), ${r.units} unit(s))`),
						].join("\n");
			return {
				content: [{ type: "text", text }],
				structuredContent: result,
			};
		},
	);

	server.registerTool(
		"create_order",
		{
			title: "Create Order",
			description:
				"Create a new order for the signed-in user's company. Validates that the customer and every product belong to your company, then inserts the order header and its lines in one transaction (all or nothing). Each line's unit_price is copied from the product's current price at sale time. Requires admin or member role. Opens an order entry form widget.",
			inputSchema: CreateOrderInputSchema,
			outputSchema: CreateOrderOutputSchema,
			annotations: {
				readOnlyHint: false,
				destructiveHint: true,
				idempotentHint: false,
				openWorldHint: false,
			},
			_meta: { ui: { resourceUri: "ui://widgets/order-form.html" } },
		},
		async ({ order_date, customer_id, items }) => {
			let result;
			try {
				result = await forTenant(connectionString, tenant.orgId, (client) =>
					createOrder(client, tenant.orgId, { order_date, customer_id, items }),
				);
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				return toolError(`Could not create the order: ${message}`);
			}
			const text = [
				`Order ${result.order_ref} created for customer ${result.customer_id}.`,
				`${result.item_count} item(s), total $${result.order_total}.`,
			].join("\n");
			return {
				content: [{ type: "text", text }],
				structuredContent: result,
			};
		},
	);

	server.registerTool(
		"search_sales_policy",
		{
			title: "Search Sales Policy",
			description:
				"Search the signed-in user's company sales policies by meaning: discount rules, returns, credit terms. Embeds the question, finds the three nearest passages for the caller's company only, and returns each with its document, file, line and similarity. Cite the document and line of every passage you use. If the tool returns abstained: true, say plainly that the company's policies do not cover the question; never fill the gap from your own knowledge.",
			inputSchema: SearchSalesPolicyInputSchema,
			outputSchema: SearchSalesPolicyOutputSchema,
			annotations: {
				readOnlyHint: true,
				destructiveHint: false,
				idempotentHint: true,
				openWorldHint: false,
			},
		},
		async ({ question, limit }) => {
			const maxPassages = limit ?? 3;
			const tenant = getTenant(mcpCtx);
			const connectionString = getTenantConnectionString(env, tenant);
			let questionVector: number[];
			try {
				const vectors = await embed(env, [question]);
				questionVector = vectors[0];
			} catch {
				return toolError("Could not embed the question right now. Retry search_sales_policy in a moment.");
			}
			try {
				const passages = await forTenant(connectionString, tenant.orgId, async (client) => {
					const { rows } = await client.query<{
						document_id: string;
						title: string;
						file: string;
						line: number;
						content: string;
						similarity: string;
					}>(
						`SELECT p.document_id, d.title, d.file, p.line, p.content,
						        1 - (p.embedding <=> $1::vector) AS similarity
						   FROM policy_passages p
						   JOIN policy_documents d
						     ON d.org_id = p.org_id AND d.document_id = p.document_id
						  WHERE p.org_id = $2
						    AND p.embedding_model = $3
						    AND d.counts = true
						  ORDER BY p.embedding <=> $1::vector
						  LIMIT $4`,
						[JSON.stringify(questionVector), tenant.orgId, embeddingModel(), maxPassages],
					);
					return rows.map((row) => ({
						document: row.title,
						file: row.file,
						line: row.line,
						content: row.content,
						similarity: Number(row.similarity),
					}));
				});
				if (passages.length === 0 || passages[0].similarity < SIMILARITY_THRESHOLD) {
					const output = {
						passages: [],
						abstained: true,
						message:
							"No policy passage is close enough to this question. Say that the policies do not cover it, and ask the AP lead.",
					};
					return {
						content: [
							{
								type: "text",
								text: "No policy passage is close enough to this question. Say that the policies do not cover it, and ask the AP lead.",
							},
						],
						structuredContent: output,
					};
				}
				const output = { passages, abstained: false };
				const text = passages
					.map((p) => `- ${p.document}, line ${p.line}: ${p.content} (similarity ${p.similarity.toFixed(2)})`)
					.join("\n");
				return {
					content: [{ type: "text", text }],
					structuredContent: output,
				};
			} catch {
				return toolError("Could not search the policies right now. Retry search_sales_policy in a moment.");
			}
		},
	);

	server.registerTool(
		"find_products",
		{
			title: "Find Products by Meaning",
			description:
				"Find products for the signed-in user's company by meaning from their descriptions (for example 'something for keeping vaccines cold'). Returns each product with its name, description and similarity. Cite the product name and description of anything you recommend.",
			inputSchema: FindProductsInputSchema,
			outputSchema: FindProductsOutputSchema,
			annotations: {
				readOnlyHint: true,
				destructiveHint: false,
				idempotentHint: true,
				openWorldHint: false,
			},
		},
		async ({ query, limit }) => {
			const maxResults = limit ?? 5;
			const tenant = getTenant(mcpCtx);
			const connectionString = getTenantConnectionString(env, tenant);
			let queryVector: number[];
			try {
				const vectors = await embed(env, [query]);
				queryVector = vectors[0];
			} catch {
				return toolError("Could not embed the query right now. Retry find_products in a moment.");
			}
			try {
				const products = await forTenant(connectionString, tenant.orgId, async (client) => {
					const { rows } = await client.query<{
						product_id: number;
						name: string;
						description: string;
						similarity: string;
					}>(
						`SELECT product_id, name, description,
						        1 - (description_embedding <=> $1::vector) AS similarity
						   FROM products
						  WHERE org_id = $2
						    AND description_embedding IS NOT NULL
						  ORDER BY description_embedding <=> $1::vector
						  LIMIT $3`,
						[JSON.stringify(queryVector), tenant.orgId, maxResults],
					);
					return rows.map((row) => ({
						productId: row.product_id,
						name: row.name,
						description: row.description,
						similarity: Number(row.similarity),
					}));
				});
				const output = { products };
				const text =
					products.length === 0
						? "No products found for this company."
						: products
								.map((p) => `- ${p.name}: ${p.description} (similarity ${p.similarity.toFixed(2)})`)
								.join("\n");
				return {
					content: [{ type: "text", text }],
					structuredContent: output,
				};
			} catch {
				return toolError("Could not search products right now. Retry find_products in a moment.");
			}
		},
	);

	server.registerTool(
		"add_policy_document",
		{
			title: "Add Policy Document",
			description:
				"Admin-only: add or replace a policy document for the signed-in user's company. Splits the content into one passage per non-empty line (one rule each), embeds each passage through the AI binding, and replaces any previous version of the document in one transaction. Returns a clear error for non-admin members and for documents that are too large.",
			inputSchema: AddPolicyDocumentInputSchema,
			outputSchema: AddPolicyDocumentOutputSchema,
			annotations: {
				readOnlyHint: false,
				destructiveHint: true,
				idempotentHint: false,
				openWorldHint: false,
			},
		},
		async ({ documentId, title, file, content }) => {
			const tenant = getTenant(mcpCtx);
			const roles = tenant.role
				.split(",")
				.map((entry) => entry.trim().toLowerCase())
				.filter(Boolean);
			if (!roles.includes("admin") && !roles.includes("owner")) {
				return toolError(
					`403 Forbidden: Only company admins can call add_policy_document. Your current role is "${tenant.role}".`,
				);
			}

			// Split into one passage per non-empty line (one rule per passage).
			const rules = content
				.split(/\r?\n/)
				.map((line) => line.trim())
				.filter((line) => line.length > 0);

			if (rules.length === 0) {
				return toolError("Document content is empty: provide at least one non-empty line.");
			}
			if (rules.length > 200) {
				return toolError(
					`Document is too large: ${rules.length} passages (max 200). Split it into smaller documents.`,
				);
			}
			if (content.length > 50000) {
				return toolError("Document is too large: content exceeds 50,000 characters.");
			}

			const connectionString = getTenantConnectionString(env, tenant);
			let vectors: number[][];
			try {
				vectors = await embed(env, rules);
			} catch {
				return toolError("Could not embed the document passages right now. Retry add_policy_document in a moment.");
			}

			try {
				const count = await forTenant(connectionString, tenant.orgId, async (client) => {
					// Replace any previous version of this document for the company.
					await client.query(
						"DELETE FROM policy_passages WHERE org_id = $1 AND document_id = $2",
						[tenant.orgId, documentId],
					);
					await client.query(
						"DELETE FROM policy_documents WHERE org_id = $1 AND document_id = $2",
						[tenant.orgId, documentId],
					);

					await client.query(
						`INSERT INTO policy_documents (org_id, document_id, title, file, counts)
						 VALUES ($1, $2, $3, $4, true)`,
						[tenant.orgId, documentId, title, file],
					);

					for (let i = 0; i < rules.length; i++) {
						await client.query(
							`INSERT INTO policy_passages (org_id, document_id, line, content, embedding, embedding_model)
							 VALUES ($1, $2, $3, $4, $5::vector, $6)`,
							[
								tenant.orgId,
								documentId,
								i + 1,
								rules[i],
								JSON.stringify(vectors[i]),
								embeddingModel(),
							],
						);
					}
					return rules.length;
				});
				const output = {
					documentId,
					passages: count,
					message: `Stored ${count} passage(s) for document "${title}" (${documentId}).`,
				};
				return {
					content: [{ type: "text", text: output.message }],
					structuredContent: output,
				};
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				return toolError(`Could not store the document: ${message}`);
			}
		},
	);

	return server;
}

// Create the stateless MCP handler once at module scope (it defaults to /mcp).
export const mcpHandler = createMcpHandler(createServer);

function withAuthCors(response: Response): Response {
	if (response.headers.has("access-control-allow-origin")) {
		return response;
	}
	const headers = new Headers(response.headers);
	headers.set("Access-Control-Allow-Origin", "*");
	return new Response(response.body, {
		status: response.status,
		statusText: response.statusText,
		headers,
	});
}

export default {
	async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
		try {
			return await handleRequest(request, env, ctx);
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			return Response.json({ error: "worker_error", detail: message }, { status: 500 });
		}
	}
}

async function handleRequest(
	request: Request,
	env: Env,
	ctx: ExecutionContext,
): Promise<Response> {
	const url = new URL(request.url);
	const baseUrl = (env.BETTER_AUTH_URL || url.origin).replace(/\/+$/, "");
	const auth = createAuth(env, baseUrl);

	if (url.pathname === "/.well-known/oauth-authorization-server") {
		return oauthProviderAuthServerMetadata(auth)(request);
	}
	if (url.pathname === "/.well-known/openid-configuration") {
		return oauthProviderOpenIdConfigMetadata(auth)(request);
	}
	if (url.pathname.startsWith("/api/auth/") || url.pathname.startsWith("/.well-known/")) {
		return auth.handler(request);
	}
	if (url.pathname === "/sign-in") {
		return renderSignInPage();
	}
	if (url.pathname === "/consent") {
		return renderConsentPage(request, auth);
	}
	if (url.pathname === "/select-organization") {
		return renderSelectOrganizationPage(request, auth);
	}
	if (url.pathname === "/accept-invitation") {
		return renderAcceptInvitationPage(request, auth);
	}
	if (url.pathname === "/mcp") {
		if (request.method === "OPTIONS") {
			return mcpHandler(request, env, ctx);
		}
		const resource = `${baseUrl}/mcp`;
		const protectedHandler = requireMcpAuth(
			auth,
			async (authedRequest, accessTokenClaims) => {
				const resolved = await resolveTenant(env, accessTokenClaims);
				if (!resolved.ok) {
					return Response.json(
						{ error: resolved.error, error_description: resolved.description },
						{
							status: resolved.status,
							...(resolved.status === 401 && {
								headers: {
									"WWW-Authenticate": `Bearer resource_metadata="${baseUrl}/.well-known/oauth-protected-resource/mcp", error="invalid_token"`,
									"Access-Control-Expose-Headers": "WWW-Authenticate",
								},
							}),
						},
					);
				}
				const authInfo = buildMcpAuthInfo(
					authedRequest,
					accessTokenClaims,
					resource,
					resolved.tenant,
				);
				return mcpHandler.fetch(authedRequest, { authInfo });
			},
			{ resource, requiredScopes: ["mcp:tools"] },
		);
		const response = await protectedHandler(request);
		return withAuthCors(response);
	}
	return new Response("Not found", { status: 404 });
}

