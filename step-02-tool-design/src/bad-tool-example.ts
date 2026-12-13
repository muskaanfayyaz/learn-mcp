import type { McpServer } from "@modelcontextprotocol/server";
import { env } from "cloudflare:workers";
import { z } from "zod";

/**
 * Deliberately badly designed tool kept isolated for comparison in TOOL_COMPARISON.md.
 * Do NOT register this in src/index.ts.
 */
export function registerBadToolExample(server: McpServer): void {
	server.registerTool(
		// Vague name: neither a model nor on-demand tool search knows what action this performs.
		"do_note",
		{
			// No description, no title, no outputSchema, and no annotations.
			inputSchema: z.object({
				// Loose schema: optional bare strings, no min/max, no enum, and no .describe().
				a: z.string().optional(),
				b: z.string().optional(),
				c: z.string().optional(),
			}),
		},
		async ({ a, b, c }) => {
			if (!a) {
				// Throws an opaque exception instead of returning a recoverable MCP tool error.
				throw new Error("bad input");
			}

			await env.NOTES.put(`bad:${Date.now()}`, JSON.stringify({ a, b, c }));

			// Bare "ok" returns no generated ID and no structuredContent for follow-up calls.
			return {
				content: [{ type: "text", text: "ok" }],
			};
		},
	);
}
