import { exports } from "cloudflare:workers";
import { expect, it } from "vite-plus/test";

type JsonRpcResponse = {
	jsonrpc: "2.0";
	id: number;
	result?: Record<string, unknown>;
	error?: { code: number; message: string };
};

async function callMcp(
	method: string,
	params: Record<string, unknown> = {},
	id = 1,
): Promise<JsonRpcResponse> {
	const response = await exports.default.fetch("https://example.com/mcp", {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			Accept: "application/json, text/event-stream",
		},
		body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
	});
	expect(response.status).toBe(200);

	const contentType = response.headers.get("content-type") ?? "";
	if (contentType.includes("application/json")) {
		return (await response.json()) as JsonRpcResponse;
	}

	// Streamable HTTP may reply as text/event-stream with `data: <json>` lines.
	const body = await response.text();
	const dataLine = body.split(/\r?\n/).find((line) => line.startsWith("data: "));
	if (!dataLine) {
		throw new Error(`Expected JSON or SSE data line in /mcp response, got: ${body}`);
	}
	return JSON.parse(dataLine.slice("data: ".length)) as JsonRpcResponse;
}

it("returns 404 outside /mcp", async () => {
	const response = await exports.default.fetch("https://example.com/");
	expect(response.status).toBe(404);
});

it("lists greet and get_time tools", async () => {
	const rpc = await callMcp("tools/list");
	const tools = rpc.result?.tools as Array<{ name: string }>;
	expect(tools.map((t) => t.name).sort()).toEqual(["get_time", "greet"]);
});

it("calls greet with a name", async () => {
	const rpc = await callMcp("tools/call", {
		name: "greet",
		arguments: { name: "Ayesha" },
	});
	const result = rpc.result as {
		content: Array<{ type: string; text: string }>;
		structuredContent: { greeting: string; name: string };
	};
	expect(result.structuredContent).toEqual({
		greeting: "Hello, Ayesha! Welcome to Stockroom's MCP server.",
		name: "Ayesha",
	});
	expect(result.content[0]?.text).toContain("Ayesha");
});

it("calls get_time with default UTC and a valid IANA timezone", async () => {
	const utcRpc = await callMcp("tools/call", {
		name: "get_time",
		arguments: {},
	});
	const utcResult = utcRpc.result as {
		structuredContent: { timezone: string; isoUtc: string; formatted: string };
	};
	expect(utcResult.structuredContent.timezone).toBe("UTC");
	expect(Date.parse(utcResult.structuredContent.isoUtc)).not.toBeNaN();

	const lahoreRpc = await callMcp("tools/call", {
		name: "get_time",
		arguments: { timezone: "Asia/Karachi" },
	});
	const lahoreResult = lahoreRpc.result as {
		structuredContent: { timezone: string; formatted: string };
	};
	expect(lahoreResult.structuredContent.timezone).toBe("Asia/Karachi");
	expect(lahoreResult.structuredContent.formatted.length).toBeGreaterThan(0);
});

it("returns a recoverable tool error for an invalid timezone", async () => {
	const rpc = await callMcp("tools/call", {
		name: "get_time",
		arguments: { timezone: "Mars/Olympus" },
	});
	const result = rpc.result as {
		isError?: boolean;
		content: Array<{ type: string; text: string }>;
	};
	expect(result.isError).toBe(true);
	expect(result.content[0]?.text).toContain("Invalid IANA timezone");
});

it("handles 20 concurrent greet calls without mixing names across requests", async () => {
	const names = Array.from(
		{ length: 20 },
		(_, index) => `User-${String(index + 1).padStart(2, "0")}`,
	);

	const responses = await Promise.all(
		names.map((name, index) =>
			callMcp(
				"tools/call",
				{
					name: "greet",
					arguments: { name },
				},
				index + 100,
			),
		),
	);

	responses.forEach((rpc, index) => {
		const expectedName = names[index];
		expect(rpc.id).toBe(index + 100);
		const result = rpc.result as {
			content: Array<{ type: string; text: string }>;
			structuredContent: { greeting: string; name: string };
		};
		expect(result.structuredContent).toEqual({
			greeting: `Hello, ${expectedName}! Welcome to Stockroom's MCP server.`,
			name: expectedName,
		});
		expect(result.content[0]?.text).toBe(
			`Hello, ${expectedName}! Welcome to Stockroom's MCP server.`,
		);
	});
});
