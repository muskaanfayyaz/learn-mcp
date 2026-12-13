# NOTES

**Live MCP server:** https://learn-mcp-step-02.muskaan-fayyaz.workers.dev/mcp

Learner write-up for step 2. (Bootcamp-owned `README.md` is left alone, per `AGENTS.md`.)

## What I built

Replaced step 1's `greet` and `get_time` demo tools in `src/index.ts` with a Stockroom account-notes toolset backed by Cloudflare Workers KV (binding `NOTES` in `cloudflare.config.ts`, namespace ID `d2f1f6e3b75144b88563a7dadf6319f8`):

- `list_notes` — lists paginated note summaries (`id`, `title`, `category`, `account`, `createdAt`) with optional `category` filtering and `cursor` pagination, without dumping full note bodies into context.
- `get_note` — fetches a single full note by `id` and labels the body as `Stored note data:` so user-entered text is framed as data rather than instructions.
- `create_note` — creates a note with a generated `note_<uuid>` ID and `createdAt` timestamp, storing the full JSON record in KV plus ASCII-safe base64-encoded UTF-8 summary metadata.
- `delete_note` — checks that the note exists (returning a recoverable error if missing) and permanently deletes it from KV.

Notes are stored in Workers KV instead of the Worker's memory because Cloudflare may route consecutive requests to different Worker isolates (and recycle idle isolates). Any state kept in a module-level `Map` would vanish between calls or disagree across copies.

## Design choices

- **Clear names and disambiguating descriptions:** Each tool name and opening description uses words a user actually says (`create_note`, `list_notes`, `get_note`, `delete_note`) and tells the model when to call sibling tools (for example, `list_notes` points to `get_note` for full body text, and `get_note`/`delete_note` point to `list_notes` when an ID is missing).
- **Tight Zod 4 schemas:** All input and output schemas are wrapped in `z.object(...)` with `.describe()` on every field, trimmed string bounds (`title` 1–120 chars, `body` 1–4000 chars, `account` 1–120 chars), a `NoteCategorySchema` enum (`account`, `follow_up`, `pricing`, `support`, `general`), an ID regex (`^note_[a-zA-Z0-9_-]+$`), and `limit` capped at `1..50`.
- **Structured output + text fallback:** Every tool defines an `outputSchema` and returns typed `structuredContent` alongside a short human-readable `content[].text` summary.
- **Tool annotations:** `list_notes` and `get_note` are marked `readOnlyHint: true`, `create_note` is marked `readOnlyHint: false, destructiveHint: false`, and `delete_note` is marked `readOnlyHint: false, destructiveHint: true` so hosts can ask for confirmation before deleting.
- **Recoverable errors:** Missing notes, invalid schemas, and KV read/write/delete failures return `{ isError: true, content: [...] }` via `toolError(...)` with actionable recovery hints instead of throwing exceptions.

## Bad vs. good: `do_note` vs. `create_note`

`src/bad-tool-example.ts` holds a deliberately badly designed tool (`registerBadToolExample`, **never registered in `src/index.ts`**), with a full comparison in `TOOL_COMPARISON.md`:

|                  | `create_note` (good, `src/index.ts`)                                                                  | `do_note` (bad, `src/bad-tool-example.ts`)                           |
| ---------------- | ----------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------- |
| **Name**         | Explicit verb + noun (`create_note`)                                                                  | Vague (`do_note`) — unclear whether it creates, reads, or deletes    |
| **Description**  | Explains what it saves, what it returns, and follow-up tools                                          | Omitted                                                              |
| **Input schema** | `title` (1–120), `body` (1–4000), `category` enum, optional `account` (1–120), all with `.describe()` | Optional bare strings (`a`, `b`, `c`) with no bounds or descriptions |
| **Output**       | `structuredContent` (`{ note }` with generated `id`) + readable summary                               | Bare `"ok"` with no ID or `structuredContent`                        |
| **Annotations**  | `readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false`            | None                                                                 |
| **Failure mode** | Schema validation messages + `{ isError: true }` KV recovery                                          | Throws `new Error("bad input")`                                      |

## Run, test, deploy

Run from `step-02-tool-design/` (in PowerShell on Windows, use `npm.cmd` / `npx.cmd` if `.ps1` execution policy is restricted):

```powershell
npm.cmd install
npm.cmd run typecheck   # cf workers types && tsc
npm.cmd test            # vp test (Vitest + @cloudflare/vitest-plugin)
npm.cmd run dev         # cf dev, local MCP endpoint at http://localhost:5173/mcp
```

Before the first deploy, create a Workers KV namespace on your own Cloudflare account and add its ID to `NOTES: bindings.kv({ id: "..." })` in `cloudflare.config.ts`:

```powershell
npx.cmd cf kv namespaces create --title learn-mcp-step-02-notes
npm.cmd run deploy      # cf deploy
```

## Five prompts to test tool selection

1. _"Jot this down for me: I just got off the phone with Ali at Karachi Foods and he needs the updated wholesale price list by Friday."_ -> `create_note`
2. _"Save another quick reminder that Lahore Mart wants us to verify their POS sync credentials next Tuesday."_ -> `create_note`
3. _"Show me all the pricing notes I've saved for customers right now."_ -> `list_notes`
4. _"Open the full details of that Karachi Foods note so I can check what Ali asked for."_ -> `get_note`
5. _"We already sent the price list to Karachi Foods—remove that note so my list stays clean."_ -> `delete_note`

## Cross-client testing (2026-12-14)

Tested against the live deployed Worker (`https://learn-mcp-step-02.muskaan-fayyaz.workers.dev/mcp`) in both clients:

- **Claude** (`screenshots/claude1.png`, `claude2.png`, `claude3.png`): Created both the Karachi Foods (`note_70353b30-91f7-46af-99b6-6f368c6ca88a`) and Lahore Mart (`note_41e8ddef-9df3-41b3-b852-a71a2d8fd72b`) notes via `create_note`, ran `list_notes` filtered to `pricing`, opened the full Karachi Foods note via `get_note`, and deleted it via `delete_note` while leaving the Lahore Mart note intact.
- **ChatGPT** (`screenshots/chatgpt.png`): Connected to `learn-mcp-step-02`, verified all four tools (`list_notes`, `get_note`, `create_note`, `delete_note`) live against the same KV namespace (reading the Lahore Mart note created in Claude, creating a temporary test note, and deleting it cleanly).

## Reflection

<!-- Write these three lines in your own words before tagging step-02-done (see docs/take-charge-of-your-own-learning.md): -->

- **What I learned:** TODO (write in your own words)
- **What was hard, and how I got past it:** TODO (write in your own words)
- **What I will learn next on my own:** TODO (write in your own words)
