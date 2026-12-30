-- 0002_tenants.sql
-- Per-company tenancy configuration, stored in D1 (the auth database).
--
-- The tenant module reads one row per org on every request (resolveTenant in
-- src/tenant.ts). It decides which Hyperdrive binding the tenant router
-- (src/db.ts getTenantConnectionString) uses:
--   shared      -> SHARED_HYPERDRIVE      (the step-08 Neon branch, RLS on)
--   enterprise  -> ENTERPRISE_HYPERDRIVE  (the company's own Neon database)
-- The company, user and role still come only from the verified token; this row
-- only records the company's tier and its database binding. No tool accepts an
-- org_id, and no tool code picks a binding — the router does, from the verified
-- tenant context.

create table "tenants" (
	"org_id" text not null primary key,
	"tier" text not null check ("tier" in ('shared', 'enterprise')),
	"database_binding" text not null,
	"created_at" date not null default current_date
);

create index "tenants_tier_idx" on "tenants" ("tier");
