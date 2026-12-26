# step-07-multi-tenancy — NOTES.md

Live MCP server: https://learn-mcp-step-07.muskaan-fayyaz.workers.dev/mcp

No secrets are recorded here. `DATABASE_URL` / `BETTER_AUTH_SECRET` values live only in
`.dev.vars` (git-ignored); `.dev.vars.example` has placeholders.

## Status

Step 7 is implemented, typechecked, and covered by the Workers cross-tenant suite
(`test/tenancy/tenancy-workers.test.ts`, 9 cases). The Worker is deployed at the
`/mcp` URL above. Not yet re-run end-to-end in this session: the Neon-backed
cross-tenant tests need a real connector `DATABASE_URL`, and live screenshots in
`claude.png` / `chatgpt.png` were not taken here.

## Architecture

- `src/tenant.ts` — `TenantContext { orgId, userId, role, tier, databaseBinding }`,
  `resolveTenant()` (identity + tenants row from D1), `getTenant()`, `tenantKey()` /
  `tenantObjectKey()` (`org:<orgId>:...`), `tenantEnvelope()`.
- `src/identity.ts` — `resolveRequestIdentity()` (claims.sub + claims.org_id, then
  membership/role re-read from D1 every request → 403 when removed/demoted) and
  `buildMcpAuthInfo()` (token, clientId, scopes, expiresAt, resource, extra.identity).
- `src/db.ts` — `getTenantConnectionString()` (picks `SHARED_HYPERDRIVE` or
  `ENTERPRISE_HYPERDRIVE` from `tenant.databaseBinding`, falls back to `DATABASE_URL`),
  `withTenant()`, `forTenant(connectionString, orgId, fn)` (fresh Client → BEGIN →
  `set_config('app.tenant_id', $1, true)` → fn → COMMIT/ROLLBACK → end), `withDbClient()`
  (catalog path, no tenant scoping), `createDbClient()` (per-request Client; error
  listener logs only `error.message`).
- `src/settings.ts` — `company_settings` read/write through `forTenant`, KV cache at
  `org:<orgId>:settings`; on a miss the default row is created with an upsert, and
  `update_company_settings` writes then deletes the cache key rather than rewriting it.
- `src/auth.ts` — `buildAuthOptions()` (D1 auth DB, `jwt()` without `settingJwtHeader`,
  `organization()` plugin, `mcp()` with `/sign-in`, `/consent`, `mcp:tools`,
  `org_id` access-token claim, CIMD plugin, `disablePaths: ["/token"]`) and
  `createAuth(env, baseUrl)`.
- `src/index.ts` — `createServer()` builds a fresh `McpServer` per request, resolves
  `tenant` via `getTenant()` and the Hyperdrive connection string once, and registers
  12 tools. `export default { fetch }` routes `/mcp` through `requireMcpAuth`,
  then `resolveTenant()` then `buildMcpAuthInfo()` then `mcpHandler.fetch()`.

Tools registered: `describe_schema`, `answer_business_question`, `compare_designs`,
`list_company_members`, `list_my_companies`, `get_company_settings`,
`update_company_settings` (admin-only), `invite_member` (admin-only), `remove_member`
(admin-only, refuses self/last-admin), `list_orders`, `get_sales_summary`, `create_order`.

Auth pages in `src/auth-pages.ts`: `/sign-in`, `/consent`, `/select-organization`,
`/accept-invitation`. `/api/auth/*` and `/.well-known/*` are forwarded to the Better
Auth handler.

## Files

- `src/index.ts` — wiring, route table, tool handlers.
- `src/tenant.ts`, `src/identity.ts`, `src/db.ts`, `src/settings.ts`, `src/auth.ts`,
  `src/auth-pages.ts`, `src/cimd-fetch.ts`, `src/sales-queries.ts`.
- `cloudflare.config.ts` — worker `learn-mcp-step-07`, `AUTH_DB` (D1
  `learn-mcp-step-07-auth`), `BETTER_AUTH_URL`,
  `SHARED_HYPERDRIVE` (`7ad445e785754fc6b12140b8be39c458`), `ENTERPRISE_HYPERDRIVE`
  (`09f2948b7259442e8a4c5ea4394a38d1`), `SETTINGS_KV`
  (`c12d5629dea340e2ac26dec1ed1c1488`), secrets-bound `DATABASE_URL`.
- `hyperdrive.json` (shared) / `hyperdrive-enterprise.json` — origin config.
- `migrations/` (D1: `0001_better_auth.sql`, `0002_tenants.sql`).
- `db/migrations/` — `0001`–`0008` on Neon; `0005` adds RLS forced on every business
  and staging table plus the connector role and `REVOKE TRUNCATE`; `0006` staging read
  grants; `0007` recreates/repairs the step-07 connector role (`NOBYPASSRLS`) with
  explicit grants; `0008_company_settings.sql` adds `company_settings` with RLS forced.
- `scripts/migrate.mjs` (`--all`, `MIGRATION_DATABASE_URLS`), `scripts/fix-checksum.mjs`,
  `scripts/seed.mjs`.
- `test/tenancy/tenancy-workers.test.ts` (9 cases: tenant rows, `list_my_companies`
  isolation, admin cannot remove other company's member, `invite_member` targets the
  caller's company, removed member → 403, no switch tool, tenant-scoped KV keys, no
  resources/prompts, no `org_id`/`user_id` in any input schema),
  `test/tenancy/tenancy-neon.test.ts` (RLS bypass, guessed IDs, per-company orders and
  summary, `WITH CHECK` rejection — needs `DATABASE_URL_CONNECTOR`).

## Neon / Cloudflare state

- Neon project `learn-mcp-steps-07-13`; branches `step-07` (shared database) and
  `step-07` plus a separate enterprise database, both with migrations 0001–0008
  applied and no pending migrations; `0007` had a BOM that was stripped.
- `learn_mcp_step_07_app` connector role (`NOBYPASSRLS`) exists on both branches.
  `neondb_owner` is superuser/`BYPASSRLS`, so it cannot prove RLS — use the connector
  role.
- Hyperdrive IDs and the KV namespace ID above are the ones wired in
  `cloudflare.config.ts`; confirm they match the live resources before deploying.
- The Worker is live at the `/mcp` URL above, so the deployed config, not just
  `cloudflare.config.ts`, is the thing to check if behaviour differs locally.
- Confirm `BETTER_AUTH_URL` matches the deployed worker origin (CIMD/consent redirects
  depend on it).

## Not yet done

- Cross-tenant Neon test run with a real connector `DATABASE_URL`
  (`test/tenancy/tenancy-neon.test.ts`, via `vitest.node.config.ts`).
- Fresh screenshots in `claude.png` / `chatgpt.png` (or extra `*.png` files) showing
  two users in different companies each seeing only their own data, and a
  cross-company request being refused, in Claude and ChatGPT.
- `step-07-done` tag and push (GitHub Desktop: **History**, right-click the commit,
  **Create Tag…**, then **Push origin**), then submit once through the form (fork URL,
  last step = 7, live `/mcp` URL).

## What the client asked for (Stockroom)

Root README: Stockroom is a fictional startup selling AI-native back-office software to
small distributors and retailers; its customers are companies with their own staff and
data, and you are its Forward Deployed Engineer. Steps 1–20 build Stockroom's first
product, a sales assistant used in Claude and ChatGPT.

Step 7's ask, from the step README: make the same server serve many companies at once
and keep them apart — a tenant context per request from the verified token only, shared
tables with row-level security for most companies and a dedicated database for
enterprise ones, per-company settings, and admin-only member management.

- **Why it matters:** one leaked `WHERE` clause or one unscoped key must still not
  expose another company's sales data; the database, not the code, has to be the guard.
- **Client constraints that shape the design:** one company per token (no switch-company
  tool), memberships re-checked every request so removal/demotion takes effect at once,
  cross-tenant behaviour passing in CI, and a step README checklist item for tenant
  isolation plus screenshots of two companies in Claude and ChatGPT.

## Reflection

- **What I learned:** Multi-tenancy means one verified token context per request, a
  single place that resolves it, and RLS on every business table; per-company state
  must be keyed by the tenant, and membership must be re-checked per request.
- **What was hard, and how I got past it:** Keeping the tenant router in one place
  (instead of each tool picking a database) and making admin-only actions work with an
  OAuth bearer token rather than a session cookie.
- **What I will learn next on my own:** Hyperdrive performance tuning and monitoring
  CPU/memory per route, and D1 query patterns for auth lookups.

