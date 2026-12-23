# step-06 hand-setup guide

Everything in this file is the **manual (hand) steps** for step-06 that an agent can't do for you
(creating Cloudflare/Neon resources, secrets, passwords). Run commands from inside
`step-06-neon-production/` unless noted. Use `npx.cmd` / `npm.cmd` / `.\node_modules\.bin\*.cmd`
(not the `.ps1` variants — blocked by PowerShell execution policy), and the **`cf` CLI** (not
`wrangler`) for D1/Workers, because this project uses `cloudflare.config.ts` with `cf`.

## Branch layout (Neon)
- `step-06` (production) ← branched from **PRODUCTION**
- `step-06-dev` (dev) ← branched from **`step-06`** (NOT step-05). Re-basing on step-06 avoids a
  migration checksum conflict (see Step 2 note). It inherits step-06's schema, RLS policies, and
  the connector role; it also inherits step-06's data (copy-on-write).

## Step 1 — Neon branches
1. Create `step-06` ← PRODUCTION.
2. Create `step-06-dev` ← `step-06`.
3. For each branch note the **unpooled** connection string (host WITHOUT `-pooler`) for
   migrations/tests, and the **pooled** one (`-pooler`) for the Worker runtime.

## Step 2 — Neon migrations 0001–0005 (step-06 only)
The runner is `scripts/migrate.mjs`; it reads `MIGRATION_DATABASE_URL` (else `DATABASE_URL_UNPOOLED`).
Use the **unpooled** string. Apply `0001–0005`, with `0005` (RLS + connector role) LAST.

```powershell
$env:MIGRATION_DATABASE_URL="postgresql://neondb_owner:<OWNER_PW>@<step-06-unpooled-host>/neondb?sslmode=require&channel_binding=require"
node --env-file=.dev.vars scripts/migrate.mjs
```
- Run as the **owner** (`neondb_owner`) — only migrations need the owner; the Worker uses the
  connector role.
- `step-06-dev` needs **no re-run** under Option A (it inherits 0001–0005 from step-06).
- The SSL `require → verify-full` note is a harmless warning.

## Step 3 — reset the connector-role password (Neon Console; the `neon` CLI isn't installed)
For **each** branch (`step-06`, `step-06-dev`): Neon console → branch → **Roles** →
`learn_mcp_step_06_readwrite` → **Reset password** → copy. You get two passwords (one per branch).
The `0005` migration created the role with a throwaway password; replace it.

## Step 4 — D1 auth database
`learn-mcp-step-06-auth` (uuid `812f9ab1-bf29-48b1-a609-a9d065b349d9`) already exists — no `create`
needed. `cloudflare.config.ts` `AUTH_DB.id` must be that uuid (it now is). Apply the auth migration:
```powershell
.\node_modules\.bin\cf.cmd d1 migrations apply 812f9ab1-bf29-48b1-a609-a9d065b349d9
```
(Stops first if you're at the free plan's 10-DB limit — see `docs/costs-and-cleanup.md`.)

## Step 5 — `.dev.vars` (git-ignored; never commit)
```powershell
Copy-Item .dev.vars.example .dev.vars
```
Set (user is the connector role `learn_mcp_step_06_readwrite`, not the owner):
- `BETTER_AUTH_SECRET=<fresh>` — generate:
  `node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"`
- `BETTER_AUTH_URL=http://localhost:8787`
- `DATABASE_URL` = **pooled step-06** host + **step-06** connector password
- `DATABASE_URL_UNPOOLED` = **unpooled step-06-dev** host + **step-06-dev** connector password

Format: `postgresql://learn_mcp_step_06_readwrite:<PW>@<host>/neondb?sslmode=require&channel_binding=require`

## Step 6 — Worker DATABASE_URL secret (temporary, until Hyperdrive)
```powershell
.\node_modules\.bin\wrangler.cmd secret put DATABASE_URL
```
Paste the **pooled step-06** connector-role connection string. Delete it when Hyperdrive takes over.

## Step 7 — Hyperdrive (later, per README)
Create a Hyperdrive config for `step-06`, add to `cloudflare.config.ts`:
`HYPERDRIVE: bindings.hyperdrive({ id: "<id>", dev: { connectionString: "<step-06 unpooled>" } })`
(query caching OFF). In `src/index.ts` use `env.HYPERDRIVE?.connectionString ?? env.DATABASE_URL`.
Until then, `DATABASE_URL` secret is the working path.

## Step 8 — verify, then commit/push in GitHub Desktop
```powershell
npm.cmd run typecheck
npm.cmd test
```
Workers tests should pass; the 8 `sales-db` tests run only if `DATABASE_URL_UNPOOLED` points at a
reachable branch (else skip). When green: GitHub Desktop → commit → push. Never commit `.dev.vars`
or secrets.

## Caveats / gotchas
- **Connector role staging grants:** `0005` grants DML on the 5 normalized tables and RLS on all
  tables, but not explicit SELECT/INSERT/DELETE on `staging.flat_sales`. `compare_designs` reads it
  and the sales-db tests seed/delete it, so add (so the connector role works end-to-end):
  `GRANT SELECT, INSERT, DELETE ON staging.flat_sales TO learn_mcp_step_06_readwrite;`
  (plus any staging table the Worker/tests query). Otherwise those calls fail as the connector role.
- **Checksums:** never edit an applied migration file (`0005` especially). A checksum mismatch means
  the file changed after being applied — add a new numbered migration instead.
- **Don't commit** `.dev.vars`, secrets, or connection strings.
