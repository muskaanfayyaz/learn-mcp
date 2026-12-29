-- 0006: Grant access to staging tables.
--
-- SELECT on every staging table lets the connector role read them for
-- diagnostics (describe_schema / compare_designs staging scope). Staging is
-- read-only for diagnostics in production.
--
-- INSERT/DELETE on staging.flat_sales is granted too so the test suite can
-- seed and clean up its own staging fixtures through `forTenant` (the same
-- code path the Worker uses). FORCED RLS still scopes every row by org_id, so
-- the connector role can only write its own company's flat_sales rows.
GRANT SELECT ON staging.flat_sales TO learn_mcp_step_06_readwrite;
GRANT INSERT, DELETE ON staging.flat_sales TO learn_mcp_step_06_readwrite;
GRANT SELECT ON staging.order_lines_1nf TO learn_mcp_step_06_readwrite;
GRANT SELECT ON staging.orders_2nf TO learn_mcp_step_06_readwrite;
GRANT SELECT ON staging.order_lines_2nf TO learn_mcp_step_06_readwrite;
