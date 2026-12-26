-- 0008_company_settings.sql
-- Per-company settings (currency, fiscal year start, sales threshold) in the
-- shared Neon database, with row-level security forced on (book lesson 19.8).
-- Runs after 0007_step_07_connector_role.sql (role + grants) so the connector
-- role below already exists.
--
-- Every row carries org_id and the policy scopes every read/write to the
-- company set in app.tenant_id for the transaction (via forTenant in
-- src/db.ts). The tenant router picks the right database; this table is the
-- shared-tier schema. Enterprise companies get the same migration on their own
-- database (scripts/migrate.mjs --all).
--
-- Settings are also cached in Workers KV under tenantKey(ctx, "settings")
-- (org:<orgId>:settings) and the cache is cleared on update.

CREATE TABLE IF NOT EXISTS company_settings (
	org_id TEXT PRIMARY KEY,
	currency TEXT NOT NULL DEFAULT 'USD' CHECK (char_length(currency) BETWEEN 3 AND 3),
	fiscal_year_start TEXT NOT NULL DEFAULT '01-01' CHECK (fiscal_year_start ~ '^[0-9]{2}-[0-9]{2}$'),
	sales_threshold NUMERIC(12, 2) NOT NULL DEFAULT 0 CHECK (sales_threshold >= 0),
	updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE company_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE company_settings FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS tenant_isolation_company_settings ON company_settings;
CREATE POLICY tenant_isolation_company_settings ON company_settings
	FOR ALL TO public
	USING (org_id = current_setting('app.tenant_id', true))
	WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- Grant the connector role (created in 0005) access to the settings table.
GRANT SELECT, INSERT, UPDATE, DELETE ON company_settings TO learn_mcp_step_07_readwrite;
