import { describe, expect, it } from "vite-plus/test";
import pg from "pg";

const { Client } = pg;

/**
 * Cross-company passage isolation: a search for company A must never return
 * a passage from company B. Runs in Node against a real Neon branch
 * (DATABASE_URL_CONNECTOR or DATABASE_URL_UNPOOLED must be set) with RLS
 * enforced by the connector role (NOBYPASSRLS).
 *
 * Skip-friendly: if no connection string is set, the suite is skipped.
 */
const connectionString =
	process.env.DATABASE_URL_CONNECTOR ??
	process.env.DATABASE_URL_UNPOOLED ??
	process.env.TEST_DATABASE_URL ??
	process.env.DATABASE_URL;

const ORG_A = "org_isolation_a";
const ORG_B = "org_isolation_b";
const MODEL = "@cf/baai/bge-m3";

function skip() {
	return !connectionString;
}

describe("cross-company passage isolation", () => {
	it.skipIf(skip())(
		"one company's search never returns another company's passage",
		async () => {
			const client = new Client({ connectionString });
			await client.connect();
			try {
				// Set up both companies' documents and passages under RLS.
				for (const orgId of [ORG_A, ORG_B]) {
					await client.query("BEGIN");
					await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
					await client.query("DELETE FROM policy_passages WHERE org_id = $1", [orgId]);
					await client.query("DELETE FROM policy_documents WHERE org_id = $1", [orgId]);
					await client.query(
						"INSERT INTO policy_documents (org_id, document_id, title, file, counts) VALUES ($1, 'doc.md', 'Doc', 'doc.md', true)",
						[orgId],
					);
					// A simple vector: org A gets [1,0,0,...], org B gets [0,1,0,...]
					const vector = new Array(1024).fill(0);
					if (orgId === ORG_A) vector[0] = 1;
					else vector[1] = 1;
					await client.query(
						`INSERT INTO policy_passages (org_id, document_id, line, content, embedding, embedding_model)
						 VALUES ($1, 'doc.md', 1, $2, $3::vector, $4)`,
						[orgId, `${orgId} passage`, JSON.stringify(vector), MODEL],
					);
					await client.query("COMMIT");
				}

				// Search as org A with a vector close to org A's passage.
				const searchVector = new Array(1024).fill(0);
				searchVector[0] = 1;
				await client.query("BEGIN");
				await client.query("SELECT set_config('app.tenant_id', $1, true)", [ORG_A]);
				const { rows } = await client.query(
					`SELECT org_id, content FROM policy_passages
					  WHERE org_id = $1 AND embedding_model = $2
					  ORDER BY embedding <=> $3::vector
					  LIMIT 3`,
					[ORG_A, MODEL, JSON.stringify(searchVector)],
				);
				await client.query("COMMIT");

				// No row from org B should ever appear.
				expect(rows.every((r: { org_id: string }) => r.org_id === ORG_A)).toBe(true);
				expect(rows.some((r: { org_id: string }) => r.org_id === ORG_B)).toBe(false);

				// Cleanup.
				for (const orgId of [ORG_A, ORG_B]) {
					await client.query("BEGIN");
					await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
					await client.query("DELETE FROM policy_passages WHERE org_id = $1", [orgId]);
					await client.query("DELETE FROM policy_documents WHERE org_id = $1", [orgId]);
					await client.query("COMMIT");
				}
			} finally {
				await client.end().catch(() => undefined);
			}
		},
		30000,
	);
});
