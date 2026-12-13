# Good vs. Bad MCP Tool Design

This comparison contrasts the deliberately poor [`registerBadToolExample`](src/bad-tool-example.ts) (`do_note`) with the production notes toolset in [`src/index.ts`](src/index.ts) (`create_note`, `list_notes`, `get_note`, and `delete_note`).

## Side-by-side comparison

| Dimension               | Bad example (`do_note` in `src/bad-tool-example.ts`)                                 | Good design (`create_note` in `src/index.ts`)                                                                                                                                                        |
| ----------------------- | ------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Tool name**           | `do_note` — ambiguous verb; could mean create, read, edit, or delete                 | `create_note` — explicit verb + noun matching user intent ("save a note")                                                                                                                            |
| **Description & title** | Omitted — the model has to guess what the tool does and when not to use it           | Clear `title` and `description` explaining what it stores, what it returns, and which follow-up tools use the returned ID                                                                            |
| **Input schema**        | Optional bare strings (`a`, `b`, `c`) with no bounds, no enum, and no `.describe()`  | `CreateNoteInputSchema` requires `title` (1–120 chars) and `body` (1–4000 chars), uses `NoteCategorySchema` enum, documents `account`, and describes every field                                     |
| **Annotations**         | None — hosts assume worst-case side effects and cannot distinguish reads from writes | `readOnlyHint: false`, `destructiveHint: false`, `idempotentHint: false`, `openWorldHint: false` (with `readOnlyHint: true` on `list_notes`/`get_note` and `destructiveHint: true` on `delete_note`) |
| **Output shape**        | Returns bare `"ok"` with no note ID and no `structuredContent`                       | Returns `structuredContent` matching `CreateNoteOutputSchema` (`{ note }`, including the generated `id`) plus a readable text summary                                                                |
| **Error handling**      | Throws `new Error("bad input")` on missing data                                      | Zod messages explain what is missing/invalid; KV errors return `{ isError: true }` with clear retry guidance                                                                                         |

## Why the good version gets called correctly more often

1. **Tool selection and search:** Clients such as `claude.ai` search tool names and leading description words when matching a user's prompt. A user saying _"Save a pricing note for Karachi Foods"_ matches `create_note` and its description words (`Create and save a new Stockroom account note...`), whereas `do_note` has no description and an ambiguous verb.
2. **Valid arguments on the first attempt:** Without `.describe()`, enums, or required fields, the model does not know what `a`, `b`, and `c` mean, so it invents keys, passes empty strings, or omits required details. Tight Zod schemas with `.describe()` and `z.enum(...)` turn the schema into unambiguous guardrails.
3. **Safe host permissions:** Splitting reads (`list_notes`, `get_note`) from writes (`create_note`) and destructive actions (`delete_note`) lets hosts auto-approve safe lookups while prompting before deletions. A single vague `do_note` forces the host to treat every call cautiously.
4. **Reliable follow-up calls and recovery:** Returning `"ok"` leaves the model with no ID for `get_note` or `delete_note`, and throwing crashes the call with nothing actionable. Returning the created `note.id` in `structuredContent` and clear `{ isError: true }` hints lets the model chain calls and recover on its own.
