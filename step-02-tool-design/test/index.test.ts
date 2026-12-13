import { exports } from "cloudflare:workers";
import { expect, it } from "vite-plus/test";

type JsonRpcResponse = {
	jsonrpc: "2.0";
	id: number;
	result?: Record<string, unknown>;
	error?: { code: number; message: string };
};

type ToolDefinition = {
	name: string;
	annotations?: {
		readOnlyHint?: boolean;
		destructiveHint?: boolean;
		idempotentHint?: boolean;
		openWorldHint?: boolean;
	};
};

type NoteSummary = {
	id: string;
	title: string;
	category: string;
	account: string | null;
	createdAt: string;
	body?: string;
};

type Note = NoteSummary & {
	body: string;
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

it("lists the four notes tools with read/write annotations", async () => {
	const rpc = await callMcp("tools/list");
	const tools = rpc.result?.tools as ToolDefinition[];
	expect(tools.map((t) => t.name).sort()).toEqual([
		"create_note",
		"delete_note",
		"get_note",
		"list_notes",
	]);

	const byName = new Map(tools.map((t) => [t.name, t]));
	expect(byName.get("list_notes")?.annotations?.readOnlyHint).toBe(true);
	expect(byName.get("get_note")?.annotations?.readOnlyHint).toBe(true);
	expect(byName.get("create_note")?.annotations?.readOnlyHint).toBe(false);
	expect(byName.get("create_note")?.annotations?.destructiveHint).toBe(false);
	expect(byName.get("delete_note")?.annotations?.readOnlyHint).toBe(false);
	expect(byName.get("delete_note")?.annotations?.destructiveHint).toBe(true);
});

it("creates, lists, reads, filters, paginates, and deletes notes in KV", async () => {
	const firstCreate = await callMcp("tools/call", {
		name: "create_note",
		arguments: {
			title: "Karachi Foods — price list",
			body: "Called Ali at Karachi Foods, wants a price list on Friday.",
			category: "pricing",
			account: "Karachi Foods",
		},
	});
	const createdOne = (firstCreate.result as { structuredContent: { note: Note } }).structuredContent
		.note;
	expect(createdOne.id).toMatch(/^note_/);
	expect(createdOne.category).toBe("pricing");
	expect(createdOne.account).toBe("Karachi Foods");

	const secondCreate = await callMcp("tools/call", {
		name: "create_note",
		arguments: {
			title: "Lahore Mart — onboarding follow-up",
			body: "Confirm POS sync credentials next Tuesday.",
			category: "follow_up",
			account: "Lahore Mart",
		},
	});
	const createdTwo = (secondCreate.result as { structuredContent: { note: Note } })
		.structuredContent.note;

	// list_notes returns summaries without full body text and supports category filtering.
	const pricingList = await callMcp("tools/call", {
		name: "list_notes",
		arguments: { category: "pricing" },
	});
	const pricingResult = pricingList.result as {
		structuredContent: { notes: NoteSummary[]; count: number };
	};
	expect(pricingResult.structuredContent.count).toBe(1);
	expect(pricingResult.structuredContent.notes[0]?.id).toBe(createdOne.id);
	expect(pricingResult.structuredContent.notes[0]?.body).toBeUndefined();

	// Pagination with limit=1 returns a cursor for the second page.
	const pageOne = await callMcp("tools/call", {
		name: "list_notes",
		arguments: { limit: 1 },
	});
	const pageOneResult = pageOne.result as {
		structuredContent: { notes: NoteSummary[]; hasMore: boolean; nextCursor: string | null };
	};
	expect(pageOneResult.structuredContent.notes).toHaveLength(1);
	expect(pageOneResult.structuredContent.hasMore).toBe(true);
	expect(pageOneResult.structuredContent.nextCursor).toBeTruthy();

	const pageTwo = await callMcp("tools/call", {
		name: "list_notes",
		arguments: { limit: 1, cursor: pageOneResult.structuredContent.nextCursor },
	});
	const pageTwoResult = pageTwo.result as {
		structuredContent: { notes: NoteSummary[] };
	};
	expect(pageTwoResult.structuredContent.notes).toHaveLength(1);
	expect(pageTwoResult.structuredContent.notes[0]?.id).not.toBe(
		pageOneResult.structuredContent.notes[0]?.id,
	);

	// get_note fetches the full body text.
	const fetched = await callMcp("tools/call", {
		name: "get_note",
		arguments: { id: createdOne.id },
	});
	const fetchedResult = fetched.result as {
		content: Array<{ type: string; text: string }>;
		structuredContent: { note: Note };
	};
	expect(fetchedResult.structuredContent.note.body).toBe(
		"Called Ali at Karachi Foods, wants a price list on Friday.",
	);
	expect(fetchedResult.content[0]?.text).toContain("Stored note data:");

	// delete_note removes the note so get_note subsequently reports not found.
	const deleted = await callMcp("tools/call", {
		name: "delete_note",
		arguments: { id: createdOne.id },
	});
	const deletedResult = deleted.result as {
		structuredContent: { deleted: boolean; id: string; title: string };
	};
	expect(deletedResult.structuredContent).toEqual({
		deleted: true,
		id: createdOne.id,
		title: "Karachi Foods — price list",
	});

	const afterDelete = await callMcp("tools/call", {
		name: "get_note",
		arguments: { id: createdOne.id },
	});
	const afterDeleteResult = afterDelete.result as {
		isError?: boolean;
		content: Array<{ type: string; text: string }>;
	};
	expect(afterDeleteResult.isError).toBe(true);
	expect(afterDeleteResult.content[0]?.text).toContain("list_notes");

	// Clean up second note.
	await callMcp("tools/call", {
		name: "delete_note",
		arguments: { id: createdTwo.id },
	});
});

it("returns recoverable errors for missing notes and rejects invalid schemas", async () => {
	const missingGet = await callMcp("tools/call", {
		name: "get_note",
		arguments: { id: "note_missing_12345" },
	});
	const missingGetResult = missingGet.result as {
		isError?: boolean;
		content: Array<{ type: string; text: string }>;
	};
	expect(missingGetResult.isError).toBe(true);
	expect(missingGetResult.content[0]?.text).toContain("list_notes");

	const missingDelete = await callMcp("tools/call", {
		name: "delete_note",
		arguments: { id: "note_missing_12345" },
	});
	const missingDeleteResult = missingDelete.result as {
		isError?: boolean;
		content: Array<{ type: string; text: string }>;
	};
	expect(missingDeleteResult.isError).toBe(true);
	expect(missingDeleteResult.content[0]?.text).toContain("nothing was deleted");

	const invalidId = await callMcp("tools/call", {
		name: "get_note",
		arguments: { id: "bad-id" },
	});
	const invalidIdResult = invalidId.result as {
		isError?: boolean;
		content: Array<{ type: string; text: string }>;
	};
	expect(invalidIdResult.isError).toBe(true);
	expect(invalidIdResult.content[0]?.text).toContain("list_notes");

	const invalidCreate = await callMcp("tools/call", {
		name: "create_note",
		arguments: { title: "   ", body: "Need price list", category: "unknown" },
	});
	const invalidCreateResult = invalidCreate.result as {
		isError?: boolean;
		content: Array<{ type: string; text: string }>;
	};
	expect(invalidCreateResult.isError).toBe(true);
	expect(invalidCreateResult.content[0]?.text).toContain("Title cannot be empty");

	const badListInput = await callMcp("tools/call", {
		name: "list_notes",
		arguments: { cursor: "   ", limit: 100 },
	});
	const badListResult = badListInput.result as {
		isError?: boolean;
		content: Array<{ type: string; text: string }>;
	};
	expect(badListResult.isError).toBe(true);
	expect(badListResult.content[0]?.text).toContain("Cursor cannot be empty");
	expect(badListResult.content[0]?.text).toContain("Limit cannot exceed 50");
});

it("returns a recoverable error if a KV record holds malformed JSON", async () => {
	const { env } = await import("cloudflare:workers");
	await env.NOTES.put("note:note_corrupt_1", "{not-valid-json");

	const rpc = await callMcp("tools/call", {
		name: "get_note",
		arguments: { id: "note_corrupt_1" },
	});
	const result = rpc.result as {
		isError?: boolean;
		content: Array<{ type: string; text: string }>;
	};
	expect(result.isError).toBe(true);
	expect(result.content[0]?.text).toContain("list_notes");

	await env.NOTES.delete("note:note_corrupt_1");
});
