-- 0009_policy_vector.sql
-- Step 8: search by meaning with pgvector on Neon.
--
-- Enables the vector extension and adds two tables for policy retrieval,
-- plus a description and its embedding on products. Every new table carries
-- org_id in its primary key and every foreign key, so a row physically
-- cannot reference another company's document or product (book lesson 19.7).
-- Forced row-level security on every new table, exactly like 0005: USING and
-- WITH CHECK on current_setting('app.tenant_id', true), set per transaction
-- by forTenant (src/db.ts). app.tenant_id is NULL outside a tenant
-- transaction, so org_id = NULL is never true and no rows are visible.
--
-- The connector role (learn_mcp_step_08_readwrite, created by 0007) gets
-- DML on the new tables. Staging tables keep their 0006 grants unchanged.
-- Applied to every tenant database: the shared branch and each enterprise
-- database, via npm run db:migrate:all (MIGRATION_DATABASE_URLS).

CREATE EXTENSION IF NOT EXISTS vector;

-- One row per policy document that counts for a company. `counts` is set by
-- the loader (the AP lead's decision in docs/data-spec.md), not by the
-- model, so a document that does not count is never loaded and can never be
-- found by a search (book lesson 19.15).
CREATE TABLE policy_documents (
	org_id TEXT NOT NULL,
	document_id TEXT NOT NULL,
	title TEXT NOT NULL,
	file TEXT NOT NULL,
	counts BOOLEAN NOT NULL DEFAULT true,
	PRIMARY KEY (org_id, document_id)
);

-- One passage per rule, each stored with its document and line number so
-- every answer can cite exactly where it came from. The embedding lives on
-- the same row as org_id (necessary: a separate passage_embeddings table
-- makes the vector index pick candidates from every company first, then
-- filter, and can come back short -- book lesson 19.13). embedding_model
-- records which model made the numbers; search refuses to run when the
-- stored model and the question's model differ.
CREATE TABLE policy_passages (
	org_id TEXT NOT NULL,
	document_id TEXT NOT NULL,
	line INT NOT NULL,
	content TEXT NOT NULL,
	embedding vector(1024) NOT NULL,
	embedding_model TEXT NOT NULL,
	PRIMARY KEY (org_id, document_id, line),
	FOREIGN KEY (org_id, document_id) REFERENCES policy_documents (org_id, document_id)
);

-- A plain sentence per sample product, so find_products can search by
-- meaning over descriptions ("something for keeping vaccines cold").
ALTER TABLE products ADD COLUMN description TEXT;
ALTER TABLE products ADD COLUMN description_embedding vector(1024);

UPDATE products
SET description = 'A lined notebook with ruled pages for meeting notes and order records.'
WHERE name = 'Notebook A';

UPDATE products
SET description = 'A blue ballpoint pen for signing delivery notes and invoices.'
WHERE name = 'Desk Pen (Blue)';

UPDATE products
SET description = 'A pack of manila file folders for storing customer and supplier paperwork.'
WHERE name = 'File Folder Pack';

UPDATE products
SET description = 'A one-litre reusable water bottle for the warehouse floor.'
WHERE name = 'Water Bottle 1L';

UPDATE products
SET description = 'A pad of sticky notes for marking pages and leaving reminders.'
WHERE name = 'Sticky Notes';

UPDATE products
SET description = 'A one-metre USB cable for charging scanners and printers.'
WHERE name = 'USB Cable 1m';

-- Grant the connector role access to the new tables (read/write for
-- search_sales_policy, find_products and add_policy_document).
GRANT SELECT, INSERT, UPDATE, DELETE ON policy_documents TO learn_mcp_step_08_readwrite;
GRANT SELECT, INSERT, UPDATE, DELETE ON policy_passages TO learn_mcp_step_08_readwrite;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO learn_mcp_step_08_readwrite;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO learn_mcp_step_08_readwrite;

-- Row-level security: FORCED on every new table, exactly like 0005.

ALTER TABLE policy_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy_documents FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_policy_documents ON policy_documents;
CREATE POLICY tenant_isolation_policy_documents ON policy_documents
	FOR ALL TO public
	USING (org_id = current_setting('app.tenant_id', true))
	WITH CHECK (org_id = current_setting('app.tenant_id', true));

ALTER TABLE policy_passages ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy_passages FORCE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS tenant_isolation_policy_passages ON policy_passages;
CREATE POLICY tenant_isolation_policy_passages ON policy_passages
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

-- Note: 0005 already enabled RLS on products with the same policy name and
-- shape; this re-run is idempotent (DROP POLICY IF EXISTS + CREATE) and
-- keeps products under the same forced RLS as every other business table.
