# Tenancy decision record — step 07 (multi-tenancy)

Decides how this server keeps each company's data apart, written before any code changes in step 07. Sources: Neon multitenancy guide and book lesson 19.7 ("Shared tables, or a database per company?"), plus lessons 19.8–19.12.

## The three ways to keep companies apart

| Question | Shared tables + row-level security | A schema per company | A database per tenant (project per tenant) |
| --- | --- | --- | --- |
| What it is | One set of tables; every business row carries `tenant_id` | One named set of tables (a Postgres schema) per company | One separate database (Neon project / branch) per company |
| What keeps companies apart | RLS `USING`/`WITH CHECK` on `current_setting('app.tenant_id', true)`, set per transaction | Which schema the connection is set to use | Which database the connection opens |
| A forgotten `WHERE company_id` filter in code | Still blocked — RLS sees only the current company's rows | Reads whichever schema the connection points at | Reads whichever database the connection opened |
| Cost per extra company | A few rows | A set of tables | A database, often its own compute |
| Export / delete one company | By `tenant_id`, through the same RLS rules | Copy or drop one schema | Copy or drop one database |
| Limits that bite | One company's heavy queries can slow the others | Thousands of schemas strain the database catalog | Connection limits and a bill per database |

### Isolation

- **Shared schema + RLS:** Strong for app data when every row carries `org_id` and every business table has RLS forced on. The database itself refuses another company's rows even when a tool's `WHERE` is dropped. Residual risk is at the boundary: KV keys, cache entries, Durable Object names, queue messages, Workflow params, task payloads, events and logs must each carry the company too, since RLS only guards Neon rows.
- **Schema per tenant:** Keeps tables apart, but not compute; thousands of schemas strain Postgres's catalog and Neon branching does not map cleanly onto per-tenant schemas. Not recommended by Neon for SaaS unless you already operate it.
- **Database per tenant:** Instance-level isolation, independent compute, per-tenant PITR and regional placement. Highest isolation but highest cost and operational complexity; migrations run once per database and a catalog (control plane) is needed to track which company maps to which database.

### Cost

Shared tables cost least per company (a few rows) and one migration runs once for everyone. Schema-per-tenant is one set of tables per company with no real Neon cost saving versus databases. Database-per-tenant bills per database/compute, but Neon scale-to-zero keeps idle projects nearly free; the Launch plan includes 100 projects and Scale 1,000.

### Migrations

Shared schema and schema-per-tenant: one migration file, run once against the shared database (schema-per-tenant adds complexity applying to each schema). Database-per-tenant: the same numbered migration must run against every company database. Step 7 adds an npm script that applies pending migrations across all tenant databases so no enterprise database drifts behind.

### Noisy neighbours

One company's heavy import or long report can slow everyone on shared compute. The fix is per-company limits (rate/quota), then moving the offender to a dedicated tier rather than sharding everyone.

### Backups and compliance

Shared schema: back up one database; export/delete one company by `tenant_id`. Database-per-tenant: per-customer PITR independently, per-region placement, per-customer backup schedule — needed when a contract requires a company's data in one country or its own backup window.

### Recommendation and decision

**Decision:** Use **shared schema with row-level security for most (shared-tier) companies**, and a **dedicated Neon database for an "enterprise" tier** company that requires its own database for compliance, size or a dedicated backup schedule.

This matches book lesson 19.7's operating rule: "Start with shared tables and row-level security. Move a company out only for a reason you can write down." Stockroom signs many small distributors on a shared plan and one large retailer that insists on its own database — exactly the split this decision covers.

**How it works at run time:** the company comes only from the verified token (never tool input). A `tenant` module (`src/tenant.ts`) resolves `{ orgId, userId, role, tier, databaseBinding }` once per request from the tenants table in D1 and passes it to every handler. The `tenant` router (`src/db.ts getTenantConnectionString`) picks the Hyperdrive from that context: shared-tier companies use the shared Hyperdrive (the step-08 Neon branch, RLS on) and enterprise companies use their own Hyperdrive (the company's own Neon database). The router falls back to the `DATABASE_URL` secret when a Hyperdrive is not wired up. No tool code knows which tier or Hyperdrive it uses — tools receive the connection string the router chose and RLS scopes every row by `org_id`.

The tenants table (`migrations/0002_tenants.sql`, in D1) holds one row per company: `org_id`, `tier` (`shared` | `enterprise`) and `database_binding` (`SHARED_HYPERDRIVE` | `ENTERPRISE_HYPERDRIVE`). The router switches on `databaseBinding`.

## Where this server touches company data — and how each gets the tenant context

The step-06 server (copied into step 07 unchanged at this point) touches company data in these places. Step 7 adds the tenant context to each:

| Place | What touches company data | How it gets the tenant context |
| --- | --- | --- |
| Tools — `describe_schema` | Reads the Neon schema catalog (tables/columns/constraints). Catalog rows are not tenant-scoped, but the response is shaped for the caller's company context. | Resolved `{ orgId, userId, role }` from the verified token; `withDbClient` (no `app.tenant_id`, since catalog is shared). Returned with `cacheScope: "private"` because it depends on the caller. |
| Tools — `answer_business_question` | Runs fixed parameterized queries against normalized tables (`customers`, `products`, `orders`, `order_items`) filtered to the caller's company. | `forTenant(connectionString, orgId, fn)` sets `app.tenant_id = orgId` for one transaction; RLS filters every row. No `org_id` is accepted as tool input. |
| Tools — `compare_designs` | Compares flat staging vs normalized tables — read-only catalog/sales data scoped to the company. | Same `forTenant` + `app.tenant_id` path as `answer_business_question`. |
| Tools — `list_orders` | Lists order rows from `orders` for the caller's company. | `forTenant`, `app.tenant_id` set per transaction; RLS filters orders by `org_id`. |
| Tools — `get_sales_summary` | Aggregates sales numbers per company. | `forTenant`, `app.tenant_id` set per transaction; RLS filters the aggregated rows. |
| Tools — `create_order` | Writes order header + lines for the caller's company; validates customer/products belong to the company. | `forTenant`, `app.tenant_id` set per transaction; writes carry `org_id`; RLS `WITH CHECK` blocks inserting another company's rows. Admin/member role enforced from resolved identity. |
| Tools — `list_company_members` | Lists members of the caller's company from D1 auth tables. | D1 query filtered by `organizationId = orgId` from resolved identity; role re-checked on every request. |
| Resources (if any exposed via `ui://` or MCP resources) | Any resource returning company data (sales, settings, notes). | Resource handler receives the MCP request context → `getRequestIdentity(ctx)` → same `orgId`; RLS / filtered queries applied. Returned with `cacheScope: "private"` when caller-dependent. |
| Prompts (step 3-era, kept) | Prompt templates may reference company-specific examples. | Prompts are static text; no company data is embedded at generation time. If a prompt reads data, it runs through the same tenant-scoped tool path. |
| Workers KV | Per-company settings cached under a key. | Keys built with `tenantKey(ctx, "settings")` → `org:<orgId>:settings`; never a bare `settings` key. Cache cleared on update. |
| Logs / traces (OpenTelemetry) | Log fields may carry company context for audit. | Log fields carry `orgId`/`userId`/`requestId` from the resolved identity; never row data or secrets. |
| Durable Objects / Queues / Workflows / Tasks / Events (later steps) | Background work carrying company data. | Every message/run/task/event carries a `TenantEnvelope` `{ orgId, userId, requestId }`; the handler re-checks membership/role in D1 before each write. |

### Tenant context resolution (added in step 7)

Resolved once per request by the `tenant` module from the verified token (the company chosen when the user connects), then re-checked against the D1 membership table on every request so removal or demotion takes effect on the next call:

- `orgId` — from `claims.org_id`, never from tool input.
- `userId` — from `claims.sub`.
- `role` — re-read from the `member` table for `(organizationId, userId)` each request.
- `tier` — read from the `tenants` table (shared or enterprise) to pick shared vs dedicated database.

No tool, resource or prompt accepts an `org_id` or `user_id` as input.

### Decision recorded in code (later)

- `tenantKey(ctx, ...parts)` — KV keys prefixed `org:<orgId>:...`
- `tenantObjectName(ctx)` — Durable Object names prefixed `org:<orgId>:...`
- `TenantEnvelope` — `{ orgId, userId, requestId }` for queue messages, Workflow params, tasks, events
- Tenant router — shared Hyperdrive for shared tier, dedicated Hyperdrive per enterprise database
- `forTenant(connectionString, orgId, fn)` — sets `app.tenant_id` for one transaction (step 6, reused)

## Test results

Two cross-tenant suites run under `npm test` (Workers + Node):

### `test/tenancy/tenancy-workers.test.ts` (Workers runtime, D1 + HTTP `/mcp`) — all pass
Two companies, one shared-tier (org A, the admin's personal workspace) and one enterprise-tier (org B, inserted directly; tenants rows recorded `shared`/`enterprise` in the tenants table). Acting as company A and trying to reach B, every attempt fails or stays scoped to A:
- `list_my_companies` as a B user shows B and never A (a B user cannot see A's org id).
- A company-A admin **cannot remove a company-B member** (`remove_member` operates on the token's org A; a B user is not a member of A → 404).
- `invite_member` acts on the caller's company (A), never B (the created invitation's `organizationId` == A).
- **Access after removal**: remove an A member as admin → that member's next tool call is HTTP 403 (membership re-checked every request).
- **No switch-company tool**: a token speaks for one org; `list_company_members` as B's admin shows B's members, not A's.
- **KV keys are tenant-scoped**: `tenantKey` for A (`org:org_a:settings`) ≠ B (`org:org_b:settings`).
- **No note/resource URIs leak**: `resources/list`, `resources/templates/list`, `prompts/list` are empty; a guessed `ui://note/123` is refused.
- **No tool input schema accepts `org_id`/`user_id`/`organizationId`** (no targeting by ID).

### `test/tenancy/tenancy-neon.test.ts` (Node, real Postgres, connector role) — runs when `DATABASE_URL_CONNECTOR` is set; skips otherwise
Seeds orgA/orgB with orders and proves, as a **NOBYPASSRLS** role, that the owner's BYPASSRLS is not used (it would give false results):
- a query with its **WHERE clause removed** still returns 0 rows of company B (forced RLS by `app.tenant_id`);
- **guessed order IDs** (B's order id/ref) are not returned to A;
- `list_orders` / `get_sales_summary` as A exclude B;
- `create_order` as A cannot insert a row carrying B's org_id (RLS WITH CHECK rejects).

The owner has `BYPASSRLS`, so the suite requires the connector role and skips (loudly) without it rather than passing via a bypass role. The portable Workers suite above passes without any Neon connection.

`npm test` = `vp test` (Workers: 49 passed incl. the 9 tenancy-workers) + `vp test --config vitest.node.config.ts` (sales-db + tenancy-neon; the latter needs `DATABASE_URL_CONNECTOR` and skips without it; sales-db needs a working Neon branch in `.dev.vars`).

## Hand-setup the learner must do (agent cannot)

Run from inside `step-08-multi-tenancy/`. Use `npx.cmd` / `npm.cmd` / `.\node_modules\.bin\*.cmd` and the `cf` CLI.

1. **Neon branches** (shared database): create `step-08` ← `step-06`, and `step-08-dev` ← `step-08`. Note the **unpooled** hosts (migrations/tests) and **pooled** hosts (Worker).
2. **Dedicated enterprise Neon database**: create it, note its unpooled host, and reset/create the connector role `learn_mcp_step_08_readwrite` with NOBYPASSRLS (migration `0005` creates it; set the password in Neon console).
3. **Hyperdrive for the shared branch**: create it (the existing `hyperdrive.json` needs its `origin-host` updated to the `step-08` unpooled host), then the enterprise one from `hyperdrive-enterprise.json` (fill `<ENTERPRISE_NEON_HOST>`). Run `npx cf hyperdrive create` for each and give the agent the IDs. Update `cloudflare.config.ts` `SHARED_HYPERDRIVE` / `ENTERPRISE_HYPERDRIVE` `id` (and `dev.connectionString` for local dev) with those IDs. Create a **Workers KV namespace** for the settings cache and set its ID as `SETTINGS_KV` in `cloudflare.config.ts`.
4. **D1 auth database**: `learn-mcp-step-09-auth` must exist (id in `cloudflare.config.ts`). Apply `cf d1 migrations apply` so `0001_better_auth.sql` and `0002_tenants.sql` run. Insert tenant rows (one per org) with `org_id`, `tier`, `database_binding`.
5. **Secrets** (`.dev.vars` local, `cf secret put` deployed): `BETTER_AUTH_SECRET` (new 64-char hex), `DATABASE_URL` (shared pooled, temporary until Hyperdrive cutover), `DATABASE_URL_UNPOOLED` (shared unpooled), and the enterprise unpooled host for migrations.
6. **Apply the numbered migrations to BOTH databases** (shared and enterprise) with `npm.cmd run db:migrate:all` after setting `MIGRATION_DATABASE_URLS` to the two unpooled OWNER URLs (newline/comma-separated; use `neondb_owner`, not the connector role — the connector role has no CREATE on `public`). If a shared branch was forked from `step-06`, `0005`/`0006` are inherited with the step-06 connector role, and `0007` creates the step-08 role, so keep `0005`/`0006` at their step-06 content and let `0007` create/grants the step-08 role. If the runner reports a checksum mismatch on an inherited migration (`0005`/`0006`) because the branch has an older copy, correct the RECORD without re-running the idempotent DDL with `npm.cmd run db:fix-checksum -- 0005` (or `0006`); it updates `schema_migrations.checksum` to the current file. The enterprise branch is fresh — migrate it from scratch (no fix needed). Also: `0007_step_08_connector_role.sql` must not start with a UTF-8 BOM (Postgres rejects it) — keep migration files BOM-free.
7. Never commit `.dev.vars`, secrets, or real connection strings.

## Company settings, membership and the no-email limit (step 7 additions)

- **Company settings** live in Neon `company_settings` (`db/migrations/0008_company_settings.sql`, after the 0007 connector-role migration), with RLS forced on and the connector role granted DML. `get_company_settings` reads them through the tenant router (shared vs enterprise Hyperdrive) and caches the result in Workers KV under `tenantKey(ctx, "settings")` = `org:<orgId>:settings`; `update_company_settings` (admin-only) writes Neon and **clears that KV key** so the next read reloads. Members get a 403-style error.
- **`list_my_companies`** is read-only: it lists every company the signed-in user belongs to from D1 `member` and tells them to reconnect to work in another company. **No tool changes the company a token speaks for** — the org comes only from the verified token, chosen at connect time.
- **`invite_member` / `remove_member`** are admin-only and write through Better Auth's organization data model (the D1 `invitation` and `member` tables the organization plugin uses) inside the tenant context, checking the caller's admin/owner role themselves. `remove_member` deletes the member row, so the removed person's next tool call is 403 (membership is re-checked every request). It refuses to remove the last admin or the caller.
- **No email is sent.** An invitation is a pending row in D1. The invitee accepts on the server's signed-in `/accept-invitation` page (carry the invitation id in the link); the page requires a **signed-in session** and accepts **only if the signed-in user's verified email matches the invited email** (case-insensitive), then adds the member and marks the invitation accepted. A signed-in user whose email does not match is refused. This is a deliberate limit: without an email sender, the only trustworthy signal is the signed-in user's own verified email, so acceptance is self-service but email-bound.
