import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";

const GreetInputSchema = z.object({
	name: z
		.string()
		.trim()
		.min(1, "Name cannot be empty.")
		.max(100, "Name must be 100 characters or fewer.")
		.describe("The name of the person to greet."),
});

const GreetOutputSchema = z.object({
	greeting: z.string().describe("The friendly greeting message."),
	name: z.string().describe("The trimmed name that was greeted."),
});

const GetTimeInputSchema = z.object({
	timezone: z
		.string()
		.trim()
		.min(1)
		.max(100)
		.optional()
		.describe(
			"Optional IANA timezone identifier (for example 'UTC', 'Asia/Karachi', or 'America/New_York'). Defaults to 'UTC'.",
		),
});

const GetTimeOutputSchema = z.object({
	timezone: z.string().describe("The resolved IANA timezone identifier."),
	isoUtc: z.string().describe("Current UTC timestamp in ISO-8601 format."),
	formatted: z.string().describe("Current date and time formatted in the target timezone."),
});

/**
 * Build a fresh McpServer instance for a single request.
 * Tools are registered here so nothing request-scoped lives in module scope.
 */
function createServer(): McpServer {
	const server = new McpServer({
		name: "learn-mcp-step-01",
		version: "0.1.0",
	});

	server.registerTool(
		"greet",
		{
			title: "Greet User",
			description:
				"Return a friendly greeting for the given person's name. Use only when asked to greet or welcome someone; do not use for time or date lookups (use get_time for those).",
			inputSchema: GreetInputSchema,
			outputSchema: GreetOutputSchema,
			annotations: {
				readOnlyHint: true,
				destructiveHint: false,
				idempotentHint: true,
				openWorldHint: false,
			},
		},
		async ({ name }) => {
			const output = {
				greeting: `Hello, ${name}! Welcome to Stockroom's MCP server.`,
				name,
			};
			return {
				content: [{ type: "text", text: output.greeting }],
				structuredContent: output,
			};
		},
	);

	server.registerTool(
		"get_time",
		{
			title: "Get Current Time",
			description:
				"Return the current date and time in an optional IANA timezone (defaults to UTC). Use when asked what time or date it is anywhere; do not use to greet someone (use greet for that).",
			inputSchema: GetTimeInputSchema,
			outputSchema: GetTimeOutputSchema,
			annotations: {
				readOnlyHint: true,
				destructiveHint: false,
				idempotentHint: false,
				openWorldHint: false,
			},
		},
		async ({ timezone }) => {
			const resolvedTimezone = timezone ?? "UTC";
			const now = new Date();

			try {
				const formatted = new Intl.DateTimeFormat("en-US", {
					timeZone: resolvedTimezone,
					dateStyle: "full",
					timeStyle: "long",
				}).format(now);

				const output = {
					timezone: resolvedTimezone,
					isoUtc: now.toISOString(),
					formatted,
				};

				return {
					content: [
						{
							type: "text",
							text: `Current time in ${resolvedTimezone}: ${formatted}`,
						},
					],
					structuredContent: output,
				};
			} catch {
				return {
					isError: true,
					content: [
						{
							type: "text",
							text: `Invalid IANA timezone "${resolvedTimezone}". Provide a standard IANA identifier such as "UTC", "Asia/Karachi", or "America/New_York", or omit timezone to default to UTC.`,
						},
					],
				};
			}
		},
	);

	return server;
}

// Create the stateless MCP handler once at module scope (it defaults to /mcp).
const mcpHandler = createMcpHandler(createServer);

export default {
	fetch(request: Request, env: Env, ctx: ExecutionContext): Response | Promise<Response> {
		const url = new URL(request.url);
		if (url.pathname === "/mcp") {
			return mcpHandler(request, env, ctx);
		}
		return new Response("Not found", { status: 404 });
	},
} satisfies ExportedHandler<Env>;
