import { requireMcpAuth } from "@better-auth/mcp";
import {
	oauthProviderAuthServerMetadata,
	oauthProviderOpenIdConfigMetadata,
} from "@better-auth/oauth-provider";
import { type McpRequestContext, McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { env } from "cloudflare:workers";
import { z } from "zod";
import { createAuth } from "./auth.ts";
import { renderConsentPage, renderSelectOrganizationPage, renderSignInPage } from "./auth-pages.ts";
import { withDbClient } from "./db.ts";
import {
	buildMcpAuthInfo,
	getRequestIdentity,
	resolveRequestIdentity,
	type RequestIdentity,
} from "./identity.ts";
import {
	answerBusinessQuestion,
	BUSINESS_QUESTIONS,
	COMPARE_QUESTIONS,
	compareDesigns,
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
 * Sales tools are scoped to identity.orgId from the verified token.
 */
function createServer(mcpCtx: McpRequestContext): McpServer {
	// Verified caller identity (userId, active orgId from token, live role from D1)
	// is resolved per request before createServer runs and exposed to handlers.
	const identity: RequestIdentity = getRequestIdentity(mcpCtx);

	const server = new McpServer({
		name: "learn-mcp-step-05",
		version: "0.1.0",
	});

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
				tables = await withDbClient(env.DATABASE_URL, (client) => describeSchema(client, effectiveScope));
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
				rows = await withDbClient(env.DATABASE_URL, (client) =>
					answerBusinessQuestion(client, identity.orgId, question, { from, to, limit }),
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
				comparison = await withDbClient(env.DATABASE_URL, (client) =>
					compareDesigns(client, identity.orgId, question, { from, to, limit }),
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
			const roles = identity.role
				.split(",")
				.map((entry) => entry.trim().toLowerCase())
				.filter(Boolean);
			if (!roles.includes("admin") && !roles.includes("owner")) {
				return toolError(
					`403 Forbidden: Only company admins can call list_company_members. Your current role is "${identity.role}".`,
				);
			}

			const rows = await env.AUTH_DB.prepare(
				'SELECT m."userId", u."name", u."email", m."role", m."createdAt" FROM "member" m INNER JOIN "user" u ON u."id" = m."userId" WHERE m."organizationId" = ? ORDER BY m."createdAt" ASC',
			)
				.bind(identity.orgId)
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
				companyId: identity.orgId,
				members,
				count: members.length,
			};

			const text =
				members.length === 0
					? "No members found for this company."
					: [
							`Company ${identity.orgId} has ${members.length} member(s):`,
							...members.map((m) => `- ${m.name} <${m.email}> (${m.role})`),
						].join("\n");

			return {
				content: [{ type: "text", text }],
				structuredContent: output,
			};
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
		if (url.pathname === "/mcp") {
			if (request.method === "OPTIONS") {
				return mcpHandler(request, env, ctx);
			}
			const resource = `${baseUrl}/mcp`;
			const protectedHandler = requireMcpAuth(
				auth,
				async (authedRequest, accessTokenClaims) => {
					const resolved = await resolveRequestIdentity(env, accessTokenClaims);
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
						resolved.identity,
					);
					return mcpHandler.fetch(authedRequest, { authInfo });
				},
				{ resource, requiredScopes: ["mcp:tools"] },
			);
			const response = await protectedHandler(request);
			return withAuthCors(response);
		}
		return new Response("Not found", { status: 404 });
	},
} satisfies ExportedHandler<Env>;
