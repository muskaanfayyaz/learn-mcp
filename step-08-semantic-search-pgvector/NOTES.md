# Step 08 Notes: Semantic Search with pgvector

## What was built

- `add_policy_document` tool: admin-only, splits a document into one passage per non-empty line, embeds via Workers AI (`@cf/baai/bge-m3`, 1024 dims), and replaces any previous version in one transaction. Returns clear errors for non-admin callers and oversized documents. Annotations: `readOnlyHint: false`, `destructiveHint: true`, `idempotentHint: false`.
- `search_sales_policy` tool: tenant-scoped semantic search with similarity threshold abstention (0.5).
- `find_products` tool: tenant-scoped product search with embeddings.
- Migration `0009_policy_vector.sql`: pgvector extension, `policy_documents`/`policy_passages` tables with `org_id` in every key, forced RLS.
- `evals/retrieval.json`: 12 questions (6 per company, 5 answerable + 1 off-topic each).
- `scripts/eval-retrieval.mjs`: reports found-in-top-three and correct abstentions; exits 1 if either drops below 100%.

## Deployed resources

- Worker: `learn-mcp-step-08`
- MCP endpoint: `https://learn-mcp-step-08.muskaan-fayyaz.workers.dev/mcp`
- D1 auth DB: `learn-mcp-step-08-auth` (id `dd9e08ce-bba8-4c66-88c3-4c1852b737cf`)
- KV namespace: `learn-mcp-step-08-notes` (id `2d77b87abcb343adba29107a44f7abb8`)
- Hyperdrive shared: `f814af69666b48cd9ae1c1a4262d1443` (Neon branch `step-08`)
- Hyperdrive enterprise: `bfb672bfebaa4f9bae29a9c770583b5b` (Neon branch `step-08-enterprise`)

## Neon branches

- `step-08`: shared tier (demo-org), created from step-07 branch
- `step-08-enterprise`: dedicated tier (trial-org)

## Secrets set (not committed)

- `BETTER_AUTH_SECRET`: 64-char hex
- `DATABASE_URL`: Neon pooled connection string (shared branch)
- `BETTER_AUTH_URL`: `https://learn-mcp-step-08.muskaan-fayyaz.workers.dev`

## Eval results (real model, threshold 0.5)

- Found in top three: 10/10 (100%)
- Abstained when it should: 2/2 (100%)

## Product search comparison (real bge-m3 model)

- Word search (ILIKE) vs meaning search (vector) on 3 product-code questions:
  - "USB cable for charging scanners": word HIT, meaning HIT → agree
  - "product 5": both miss → agree (numeric codes defeat both)
  - "paperwork folders for customers": word miss, meaning HIT → DISAGREE
- Meaning alone found 2/3; hybrid union also 2/3 → no added coverage from hybrid.
- **Decision: do not add hybrid search.**

## Key behaviors verified

- `list_orders` returns only the caller's company's rows (RLS enforced via `app.tenant_id`).
- `update_company_settings` returns 403 for members, succeeds for admins.
- Cross-company order lookup by ID returns 404 (row hidden by RLS).
- `search_sales_policy` cites only the current company's documents.
- Cross-company passage isolation test passes (Node test against real Neon).
