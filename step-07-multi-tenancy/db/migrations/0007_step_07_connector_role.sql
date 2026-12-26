-- 0007: Create the Step 07 connector role and grant least-privilege access.
-- RLS policies were already created by migration 0005 and are inherited
-- from the Step 06 branch. Do not recreate or weaken them here.

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_roles
        WHERE rolname = 'learn_mcp_step_07_readwrite'
    ) THEN
        CREATE ROLE learn_mcp_step_07_readwrite
            WITH LOGIN NOBYPASSRLS;
    END IF;
END $$;

GRANT CONNECT ON DATABASE neondb TO learn_mcp_step_07_readwrite;
GRANT USAGE ON SCHEMA public TO learn_mcp_step_07_readwrite;
GRANT USAGE ON SCHEMA staging TO learn_mcp_step_07_readwrite;

GRANT SELECT, INSERT, UPDATE, DELETE
    ON customers, categories, products, orders, order_items
    TO learn_mcp_step_07_readwrite;

GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public
    TO learn_mcp_step_07_readwrite;

ALTER DEFAULT PRIVILEGES IN SCHEMA public
    GRANT USAGE, SELECT ON SEQUENCES TO learn_mcp_step_07_readwrite;

REVOKE TRUNCATE ON customers, categories, products, orders, order_items
    FROM learn_mcp_step_07_readwrite;

-- Staging permissions: read diagnostics and allow test fixture cleanup.
GRANT SELECT ON staging.flat_sales TO learn_mcp_step_07_readwrite;
GRANT INSERT, DELETE ON staging.flat_sales TO learn_mcp_step_07_readwrite;
GRANT SELECT ON staging.order_lines_1nf TO learn_mcp_step_07_readwrite;
GRANT SELECT ON staging.orders_2nf TO learn_mcp_step_07_readwrite;
GRANT SELECT ON staging.order_lines_2nf TO learn_mcp_step_07_readwrite;
