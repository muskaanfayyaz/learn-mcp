# NOTES

**Live MCP server:** https://learn-mcp-step-03.muskaan-fayyaz.workers.dev/mcp

Learner write-up for step 3. (Bootcamp-owned `README.md` is left alone, per `AGENTS.md`.)

## What I built

Extended the Stockroom notes server from step 2 in `src/index.ts` (backed by the dedicated `learn-mcp-step-03-notes` Workers KV namespace, ID `7b5fb411a0184d8eaca86af2dfd51d14`) with resources, list-changed notifications, and one prompt:

- **Resources (`note://{id}`):** Registered a `ResourceTemplate("note://{id}", { list })` via `server.registerResource(...)` so `resources/list` publishes every saved note (`note://<id>`), `resources/templates/list` advertises `note://{id}`, and `resources/read` validates the ID and returns the stored note text clearly framed as data (or throws `ResourceNotFoundError`, `-32602`, if missing/invalid).
- **List-changed notifications:** Exported `mcpHandler` and called `mcpHandler.notify.resourcesChanged()` whenever `create_note` or `delete_note` succeeds in KV, publishing `notifications/resources/list_changed` to clients holding an open `subscriptions/listen` stream on that handler instance.
- **Prompt (`summarize_notes`):** Registered one prompt with an optional string `tag` argument (`SummarizeNotesArgsSchema` wrapped in `z.object(...)`) whose user message instructs the model to inspect attached `note://` resources and call `list_notes` / `get_note` while treating note bodies strictly as data.

## Why MCP prompts are rarely used today vs. skills served over MCP (step 10)

MCP prompts remain in the 2026-07-28 specification, yet most production servers rarely rely on them and instead ship reusable procedures as **skills over MCP** (`skill://` resources, covered in step 10):

- **Who picks it:** A **prompt** is **user-controlled**—a person must notice it in a slash menu or prompt picker, select it manually, and fill in string-only arguments. A **skill served over MCP** is **model-selected**—the model discovers available skills and reads the right skill on its own whenever the user's request calls for that workflow, without forcing the user to memorize slash commands.
- **When it loads:** A **prompt** only injects starter `messages[]` at the moment the user clicks or invokes it. A **skill** loads **on demand** mid-conversation (via `resources/read` on a `skill://...` URI) right when the task needs that procedure, keeping the context window small on turns where the skill is irrelevant.
- **Why it works better across clients:** Host apps vary widely in whether and how they expose prompt menus and prompt arguments in their UI. Because skills build on **resources** (`skill://`) and standard tool/instruction flows that the model drives, the same procedural know-how works reliably across Claude, ChatGPT, and other MCP clients—and in multi-tenant apps (step 10) can be scoped per company.

## Server review: tool, resource, or prompt?

Every capability currently registered in `src/index.ts`:

| Feature                         | Primitive    | Why it belongs here                                                                                                                                                                               |
| ------------------------------- | ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `create_note`                   | **Tool**     | Mutates state in Workers KV and emits `resourcesChanged()`. Requires model-supplied structured arguments (`title`, `body`, `category`, `account`) validated by Zod.                               |
| `delete_note`                   | **Tool**     | Irreversible destructive side effect (`destructiveHint: true`) that removes a KV record and emits `resourcesChanged()`. Only tools carry side effects and confirmation hints.                     |
| `list_notes`                    | **Tool**     | Read-only (`readOnlyHint: true`), but uses model-chosen parameters (`category`, `limit`, `cursor`) for filtering and pagination so the model fetches compact summaries on demand.                 |
| `get_note`                      | **Tool**     | Read-only (`readOnlyHint: true`) lookup by `id`. Duplicates `note://{id}` intentionally so the model can fetch a note autonomously and clients without resource pickers still have full parity.   |
| `note://{id}` (`note` template) | **Resource** | Read-only data at a stable URI (`note://<id>`) that the **host app or user** can browse (`resources/list`) and attach explicitly (`resources/read`) before or during a conversation.              |
| `summarize_notes`               | **Prompt**   | User-controlled message template (`prompts/get`) for a repeatable workflow ("summarize my notes", optionally for a `tag`) triggered manually from a host menu with zero server-side side effects. |

### What should move or change next

- **Move `summarize_notes` from a prompt to a skill over MCP (`skill://...`) in step 10:** Prompts rely on the user spotting a slash menu and are surfaced inconsistently across clients. Packaging the summary workflow as a `skill://` resource lets the model discover and load it automatically whenever a rep asks for a weekly or account summary in plain conversation.
- **Keep `get_note` alongside `note://{id}` (do not remove either):** Even though both read a single note, they serve different controllers—the model calls `get_note`, while the user/host attaches `note://{id}`. Keeping both preserves compatibility across Claude, ChatGPT, and headless API clients.
- **Align `summarize_notes`'s `tag` argument with `NoteSchema`:** Notes currently store a `category` enum (`account`, `follow_up`, `pricing`, `support`, `general`) and an optional `account` string rather than a `tags` field. Either add `completable(...)` completion values on `tag` backed by those categories/accounts, or introduce an explicit `tags` array on notes in a later step so filtering is exact.
- **Keep pagination and search as tools (not resource templates):** Filtered queries (`category`, `limit`, `cursor`) fit `list_notes` better than combinatorial resource URIs (`notes://category/{c}/page/{p}`), which would clutter `resources/list`.
- **Add per-user authorization to `note://{id}` in step 4 and move live notifications to a Durable Object in step 11:** Once Better Auth lands in step 4, `resources/list` and `resources/read` must scope notes to the signed-in user/company just like `list_notes` and `get_note` (returning `ResourceNotFoundError` for unauthorized IDs). And because `workerd` blocks cross-request writes to another request's `ReadableStream` on `InMemoryServerEventBus`, live multi-request `subscriptions/listen` push notifications should move to a Durable Object when needed.

## Run and test

Run from `step-03-resources-and-prompts/`:

```powershell
npm.cmd run typecheck
npx.cmd vp check src test cloudflare.config.ts package.json tsconfig.json vite.config.ts vitest.config.ts
npm.cmd test -- --run
npm.cmd run dev
```

