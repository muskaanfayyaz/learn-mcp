-- 0005_rls_and_connector_role.sql
-- Step 6: row-level security on every business table and a least-privilege
-- connector role for the Worker.
--
-- The connector role (learn_mcp_step_06_readwrite) is created with SQL, not
-- the Neon Console/API, because those grant neon_superuser (BYPASSRLS),
-- which would skip every RLS policy. NOBYPASSRLS is essential.
--
-- The owner role (migration role) runs this script. RLS is FORCED so even
-- table owners cannot skip policies (book lesson 19.8).
--
-- Policy: see/write only rows whose org_id matches app.tenant_id for this
-- transaction. The policy applies to ALL roles (TO public), not only the
-- connector role, because FORCE ROW LEVEL SECURITY makes policies apply to
-- table owners too (book lesson 19.8). Failing closed: app.tenant_id is NULL
-- when no company is set (set only inside forTenant), so org_id = NULL is
-- never true and no rows are visible (book lesson 19.9).
--
-- The connector role's password is a throwaway placeholder here. Rotate it
-- after applying (Neon Console / CLI / API) and update the Hyperdrive config
-- or DATABASE_URL secret with the real value. Never commit the real password.

DO $$
BEGIN
	IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'learn_mcp_step_06_readwrite') THEN
		CREATE ROLE learn_mcp_step_06_readwrite WITH LOGIN PASSWORD 'Step06Connector!2026#qW7xP9mR2vL';
	END IF;
END $$;

GRANT CONNECT ON DATABASE neondb TO learn_mcp_step_06_readwrite;
GRANT USAGE ON SCHEMA public TO learn_mcp_step_06_readwrite;
GRANT USAGE ON SCHEMA staging TO learn_mcp_step_06_readwrite;

GRANT SELECT, INSERT, UPDATE, DELETE ON customers TO learn_mcp_step_06_readwrite;
GRANT SELECT, INSERT, UPDATE, DELETE ON categories TO learn_mcp_step_06_readwrite;
GRANT SELECT, INSERT, UPDATE, DELETE ON products TO learn_mcp_step_06_readwrite;
GRANT SELECT, INSERT, UPDATE, DELETE ON orders TO learn_mcp_step_06_readwrite;
GRANT SELECT, INSERT, UPDATE, DELETE ON order_items TO learn_mcp_step_06_readwrite;

GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO learn_mcp_step_06_readwrite;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO learn_mcp_step_06_readwrite;

-- RLS does not apply to TRUNCATE, so neither role may truncate.
REVOKE TRUNCATE ON customers, categories, products, orders, order_items FROM learn_mcp_step_06_readwrite;

-- --- Row-level security: FORCED on every business table --------------------

ALTER TABLE customers ENABLE ROW LEVEL SECURITY;
ALTER TABLE customers FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_customers ON customers;
CREATE POLICY tenant_isolation_customers ON customers
	FOR ALL TO public
	USING (org_id = current_setting('app.tenant_id', true))
	WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE categories ENABLE ROW LEVEL SECURITY;
ALTER TABLE categories FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_categories ON categories;
CREATE POLICY tenant_isolation_categories ON categories
	FOR ALL TO public
	USING (org_id = current_setting('app.tenant_id', true))
	WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE products ENABLE ROW LEVEL SECURITY;
ALTER TABLE products FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_products ON products;
CREATE POLICY tenant_isolation_products ON products
	FOR ALL TO public
	USING (org_id = current_setting('app.tenant_id', true))
	WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE orders FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_orders ON orders;
CREATE POLICY tenant_isolation_orders ON orders
	FOR ALL TO public
	USING (org_id = current_setting('app.tenant_id', true))
	WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE order_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE order_items FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_order_items ON order_items;
CREATE POLICY tenant_isolation_order_items ON order_items
	FOR ALL TO public
	USING (org_id = current_setting('app.tenant_id', true))
	WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- The staging tables are read-only for diagnostics (describe_schema /
-- compare_designs staging scope). RLS protects them too so a leaked query
-- cannot read another company's flat rows.
ALTER TABLE staging.flat_sales ENABLE ROW LEVEL SECURITY;
ALTER TABLE staging.flat_sales FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_flat_sales ON staging.flat_sales;
CREATE POLICY tenant_isolation_flat_sales ON staging.flat_sales
	FOR ALL TO public
	USING (org_id = current_setting('app.tenant_id', true))
	WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE staging.order_lines_1nf ENABLE ROW LEVEL SECURITY;
ALTER TABLE staging.order_lines_1nf FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_order_lines_1nf ON staging.order_lines_1nf;
CREATE POLICY tenant_isolation_order_lines_1nf ON staging.order_lines_1nf
	FOR ALL TO public
	USING (org_id = current_setting('app.tenant_id', true))
	WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE staging.orders_2nf ENABLE ROW LEVEL SECURITY;
ALTER TABLE staging.orders_2nf FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_orders_2nf ON staging.orders_2nf;
CREATE POLICY tenant_isolation_orders_2nf ON staging.orders_2nf
	FOR ALL TO public
	USING (org_id = current_setting('app.tenant_id', true))
	WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE staging.order_lines_2nf ENABLE ROW LEVEL SECURITY;
ALTER TABLE staging.order_lines_2nf FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_order_lines_2nf ON staging.order_lines_2nf;
CREATE POLICY tenant_isolation_order_lines_2nf ON staging.order_lines_2nf
	FOR ALL TO public
	USING (org_id = current_setting('app.tenant_id', true))
	WITH CHECK (org_id = current_setting('app.tenant_id', true));

-- The owner role (neon_superuser / migration role) owns these tables. FORCE
-- makes RLS apply to it too, so the migration and seed scripts must set
-- app.tenant_id via set_config inside each transaction, exactly as forTenant
-- does, or they will see no rows.
