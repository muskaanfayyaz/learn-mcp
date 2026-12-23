# step-06 — row-level security & production data access notes

This file records the security design and the planted-bug test methodology for
step-06. It contains no secrets.

## Branch layout (Neon)
- `step-06` (production) ← branched from PRODUCTION.
- `step-06-dev` (dev) ← branched from `step-06` (re-based on production so it
  inherits 0001–0005, RLS, and the connector role; avoids a migration checksum
  conflict that occurred when it was based on step-05).

## Two roles
- **Owner role** (`neondb_owner`, the migration/seed role): runs `db/migrations`
  and `scripts/seed.mjs`. Owns the tables, but FORCED RLS means it can see or
  write business rows only when `app.tenant_id` is set for the transaction.
- **Connector role** (`learn_mcp_step_06_readwrite`): what the Worker connects
  as. Created with SQL (never the Neon Console/API, which grants `neon_superuser`
  → `BYPASSRLS`). `NOBYPASSRLS`. Granted only `SELECT/INSERT/UPDATE/DELETE` on
  business tables + sequence usage; `TRUNCATE` revoked. Cannot change schema.

## Row-level security (book lessons 19.8, 19.9)
Migration `0005_rls_and_connector_role.sql`:
- `ENABLE ROW LEVEL SECURITY` **and** `FORCE ROW LEVEL SECURITY` on every
  business table (and staging tables) — FORCE makes policies apply to table
  owners too, so the owner/migration role is not exempt.
- One policy per table, `FOR ALL TO public` (all roles, not only the connector
  role), with
  `USING (org_id = current_setting('app.tenant_id', true))` and the same
  `WITH CHECK` — reads and writes are scoped to the company set for the
  transaction.
- Failing closed: `app.tenant_id` is `NULL` when no company is set, so
  `org_id = NULL` is never true and no rows are visible.

## Tenant context
`src/db.ts` exports `forTenant(connectionString, orgId, fn)`: opens one
transaction, runs `SELECT set_config('app.tenant_id', $1, true)` with the
company from the verified token as a bound parameter, runs the tool's queries,
then commits (or rolls back on error). `set_config(..., true)` is
transaction-scoped, so a pooled connection never carries a company to the next
request. Every business data tool (`list_orders`, `get_sales_summary`,
`create_order`, `answer_business_question`, `compare_designs`) uses `forTenant`;
none call `withDbClient` directly. `describe_schema` reads only the catalog,
so it uses `withDbClient`.

Migration and seed scripts set the company the same way (FORCE applies to the
owner role too):
- `scripts/migrate.mjs` sets `app.tenant_id` (`MIGRATION_TENANT_ID`, default
  `demo-org`) inside each migration transaction.
- `scripts/seed.mjs` sets `app.tenant_id` to the target org inside its
  transaction before copying business rows.

## Gaps closed (lesson 19.10)
- "Not found" is identical whether a row is missing or belongs to another
  company — no tool exposes single-row existence; lookups return zero rows in
  both cases (covered by the data matrix test).
- No `SECURITY DEFINER` functions, no materialized views, no non-`security_invoker`
  views in `public`/`staging` (asserted by test).
- Neither role may `TRUNCATE` (RLS does not apply to `TRUNCATE`): connector
  role never granted it (asserted via `information_schema.role_table_grants`).
- Rows never appear in logs or errors (`src/db.ts` logs only `error.message`).

## Data matrix test (lesson 19.12)
`test/sales-db.test.ts` — "data matrix: every table and tool hides the other
company's rows": acts as orgA against every table and tool (`list_orders`,
`get_sales_summary`, `answer_business_question`, `compare_designs`,
`create_order`, direct table reads) and asserts orgB's rows never appear,
including that orgA looking up orgB's order returns the same zero rows as a
never-existing id (no existence leak).

## Planted-bug methodology (and which check catches which)
Per the step brief, two bugs were planted so the data matrix had to catch them
before being removed, and a third was planted to show a limitation plus a fix:

1. **Bug — policy with `WITH CHECK (true)`.** Planted on a business table,
   then the data matrix was run as orgA attempting to insert a row with
   orgB's `org_id`. Correct policy (`WITH CHECK (org_id = app.tenant_id)`)
   rejects it (`expect(...).rejects.toThrow()`); buggy policy lets it succeed,
   so the matrix's rejection assertion fails and the bug is caught.
   **Caught by: data matrix test.** Removed after confirmation.

2. **Bug — a business query run outside `forTenant`.** Planted by calling a
   read tool through `withDbClient` (no `app.tenant_id` set). RLS fails closed
   (`tenant_id = NULL`), so the matrix's expected revenue/count assertion
   fails and the bug is caught.
   **Caught by: data matrix test.** Removed after confirmation.

3. **Bug — a tool query with no `org_id` in its `WHERE` clause.** Planted by
   removing the `org_id` filter from one tool's SQL. The data matrix does **not**
   catch it, because RLS still adds `org_id = app.tenant_id` and hides the other
   company's rows — the matrix acting as orgA sees only orgA rows either way.
   **Caught by: query-guard test** (`query guard: every business query filters
   by org_id`), which scans each data tool's SQL for `org_id` and fails when a
   business query lacks it. This guard remains as a permanent check.

Bugs 1 and 2 were removed once the matrix caught them; bug 3 is guarded by the
query-guard test. The final committed code contains no planted bugs.

## Deployment (2026-12-23)
- Worker deployed: `https://learn-mcp-step-06.muskaan-fayyaz.workers.dev` (MCP at `/mcp`).
- Secrets set via `--secrets-file`: `BETTER_AUTH_SECRET`, `DATABASE_URL` (connector role →
  production branch `step-06`, direct endpoint, `sslmode=require`).
- D1 auth DB `learn-mcp-step-06-auth` (uuid `812f9ab1-...`) has Better Auth tables applied
  (16 tables; `num_tables` count was stale in `cf d1 list`).
- Migrations 0001–0005 were already applied on the production branch; 0006 (staging grants)
  applied directly via SQL + recorded in `schema_migrations` (migrate script blocked by a
  pre-existing 0005 checksum mismatch on both branches).
- Connector role password (`learn_mcp_step_06_readwrite`) had to be reset on the **production**
  project (`ep-flat-glade-be9q2yks`) separately from the dev project (`ep-frosty-pond`);
  Neon roles are project-scoped, not branch-scoped.
- Verified end-to-end in ChatGPT: `listOrders` and `getSalesSummary` return successfully
  (empty for a fresh personal org; seeded org `6lPEwbNAUsiX6GlodWHP0ZijYZOQycuL` with 1 order).
- Hyperdrive still unwired (step 7). Worker connects directly via `DATABASE_URL`.
