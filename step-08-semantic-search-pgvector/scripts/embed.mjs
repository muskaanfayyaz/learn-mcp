#!/usr/bin/env node
/**
 * Load short sales policies for two companies into Neon: split each document
 * into one passage per rule, embed each passage with @cf/baai/bge-m3 on
 * Workers AI, and store the passages under row-level security for each
 * company.
 *
 * The Workers AI API token is read from WORKERS_AI_API_TOKEN in a git-ignored
 * file (.env.embed or .secrets/embeddings.env). It is deliberately NOT named
 * CLOUDFLARE_API_TOKEN, because cf reads that one for deploys too and it must
 * not be confused with a deploy credential.
 *
 * CLOUDFLARE_ACCOUNT_ID is also required (from Workers & Pages > Account
 * Details).
 *
 * Usage:
 *   WORKERS_AI_API_TOKEN=<token> CLOUDFLARE_ACCOUNT_ID=<id> \
 *     DATABASE_URL_UNPOOLED=<unpooled owner URL> node scripts/embed.mjs
 *
 * The token is never printed; only host, database and role are shown.
 */
import pg from "pg";
import { readFile } from "node:fs/promises";

const { Client } = pg;
const EMBEDDING_MODEL = "@cf/baai/bge-m3";
const EMBEDDING_DIMENSIONS = 1024;
const WORKERS_AI_URL =
	"https://api.cloudflare.com/client/v4/accounts/{accountId}/ai/run/" +
	EMBEDDING_MODEL;

// Two companies' sales policies, each as numbered rules. One passage per rule.
// The trial company's discount limit is lower than demo-org's (10% vs 15/20%),
// so the same question ("what discount may I give a new customer?") returns
// each company's own rule when asked as that company.
const POLICIES = {
	"demo-org": {
		name: "demo-org (shared tier)",
		documents: [
			{
				document_id: "discounts.md",
				title: "Discount policy",
				file: "data-demo/policies/discounts.md",
				rules: [
					"New customers may be given a discount of up to 15 percent.",
					"Approved resellers may be given a discount of up to 20 percent.",
					"Seasonal promotions may run for up to four weeks at a time.",
				],
			},
			{
				document_id: "returns.md",
				title: "Returns policy",
				file: "data-demo/policies/returns.md",
				rules: [
					"Items may be returned within thirty days of purchase if unopened.",
					"Opened items may be returned within fourteen days for store credit only.",
					"Refunds are issued to the original payment method.",
				],
			},
			{
				document_id: "credit.md",
				title: "Credit terms",
				file: "data-demo/policies/credit.md",
				rules: [
					"Invoices are due within thirty days of the invoice date.",
					"Overdue invoices carry a one and a half percent monthly charge.",
					"Credit may be stopped for accounts more than sixty days overdue.",
				],
			},
		],
	},
	"trial-org": {
		name: "trial-org (enterprise tier, lower discount limit)",
		documents: [
			{
				document_id: "discounts.md",
				title: "Discount policy",
				file: "data-trial/policies/discounts.md",
				rules: [
					"New customers may be given a discount of up to ten percent.",
					"Approved resellers may be given a discount of up to ten percent.",
					"Seasonal promotions may run for up to two weeks at a time.",
				],
			},
			{
				document_id: "returns.md",
				title: "Returns policy",
				file: "data-trial/policies/returns.md",
				rules: [
					"Items may be returned within thirty days of purchase if unopened.",
					"Opened items may not be returned.",
					"Refunds are issued to the original payment method.",
				],
			},
			{
				document_id: "credit.md",
				title: "Credit terms",
				file: "data-trial/policies/credit.md",
				rules: [
					"Invoices are due within fifteen days of the invoice date.",
					"Overdue invoices carry a two percent monthly charge.",
					"Credit may be stopped for accounts more than thirty days overdue.",
				],
			},
		],
	},
};

function pickConnectionString() {
	for (const name of [
		"MIGRATION_DATABASE_URL",
		"DATABASE_URL_UNPOOLED",
		"TEST_DATABASE_URL",
		"DATABASE_URL",
	]) {
		if (process.env[name]) return { name, value: process.env[name] };
	}
	return { name: null, value: null };
}

function describeTarget(connectionString) {
	try {
		const url = new URL(connectionString);
		return `host=${url.hostname} database=${url.pathname.replace(/^\//, "")} role=${url.username}`;
	} catch {
		return "host=<unparseable connection string>";
	}
}

async function embedTexts(texts) {
	const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
	const token = process.env.WORKERS_AI_API_TOKEN;
	if (!accountId || !token) {
		throw new Error(
			"Set CLOUDFLARE_ACCOUNT_ID and WORKERS_AI_API_TOKEN (from a git-ignored " +
				"file such as .env.embed) before running the embed script.",
		);
	}
	const url = WORKERS_AI_URL.replace("{accountId}", accountId);
	const response = await fetch(url, {
		method: "POST",
		headers: {
			Authorization: `Bearer ${token}`,
			"Content-Type": "application/json",
		},
		body: JSON.stringify({ text: texts }),
	});
	if (!response.ok) {
		const body = await response.text().catch(() => "");
		throw new Error(`Workers AI embed failed (${response.status}): ${body}`);
	}
	const json = await response.json();
	if (!json.success) {
		throw new Error(
			`Workers AI embed returned an error: ${JSON.stringify(json.errors)}`,
		);
	}
const raw = json.result?.data ?? [];
	let vectors;
	if (raw.length > 0 && Array.isArray(raw[0])) {
		vectors = raw;
	} else {
		vectors = [raw];
	}
	if (vectors.length !== texts.length) {
		throw new Error(
			`Embedding returned ${vectors.length} vectors for ${texts.length} texts.`,
		);
	}
	for (const vector of vectors) {
		if (!Array.isArray(vector) || vector.length !== EMBEDDING_DIMENSIONS) {
			throw new Error(
				`Embedding returned ${vector == null ? "missing" : vector.length} dimensions; expected ${EMBEDDING_DIMENSIONS}.`,
			);
		}
	}
	return vectors;
}

async function main() {
	const { name: envName, value: connectionString } = pickConnectionString();
	if (!connectionString) {
		console.error(
			"No database connection string found. Set DATABASE_URL_UNPOOLED " +
				"(see .dev.vars.example); the value is never printed.",
		);
		process.exit(1);
	}
	console.log(`Embed target (${envName}): ${describeTarget(connectionString)}`);
	console.log(`Embedding model: ${EMBEDDING_MODEL} (${EMBEDDING_DIMENSIONS} dimensions)`);

	const client = new Client({ connectionString });
	client.on("error", (error) => {
		console.error("Postgres client error:", error.message);
	});

	try {
		await client.connect();
		await client.query("BEGIN");

		// Pre-flight: the script runs DML under FORCED RLS, so it must set the
		// company for each transaction and connect as a role with INSERT rights
		// (the owner, not the least-privilege connector role).
		const { rows: roleRows } = await client.query(
			"SELECT current_user AS role, has_table_privilege(current_user, 'policy_passages', 'INSERT') AS can_insert",
		);
		const role = roleRows[0]?.role ?? "?";
		if (!roleRows[0]?.can_insert) {
			throw new Error(
				`Connected as "${role}", which cannot INSERT into policy_passages. ` +
					"Run the embed script as the Neon OWNER (neondb_owner) using the unpooled owner URL.",
			);
		}
		console.log(`Connected as owner role: ${role}`);

		const companies = Object.entries(POLICIES);
		for (const [orgId, company] of companies) {
			// Set the company for this transaction so FORCED RLS (0005/0009)
			// lets us write only this company's rows.
			await client.query("SELECT set_config('app.tenant_id', $1, true)", [
				orgId,
			]);

			// Delete any previous version of this company's documents so a
			// re-run replaces rather than duplicates.
			await client.query(
				"DELETE FROM policy_passages pp USING policy_documents pd WHERE pp.document_id = pd.document_id AND pd.org_id = $1",
				[orgId],
			);
			await client.query("DELETE FROM policy_documents WHERE org_id = $1", [
				orgId,
			]);

			for (const document of company.documents) {
				// One passage per rule: each rule becomes one passage row with
				// its document and line number, so every answer can cite exactly
				// where it came from.
				await client.query(
					`INSERT INTO policy_documents (org_id, document_id, title, file, counts)
					 VALUES ($1, $2, $3, $4, true)`,
					[orgId, document.document_id, document.title, document.file],
				);

				const vectors = await embedTexts(document.rules);
				for (let i = 0; i < document.rules.length; i++) {
					const line = i + 1;
					await client.query(
						`INSERT INTO policy_passages (org_id, document_id, line, content, embedding, embedding_model)
						 VALUES ($1, $2, $3, $4, $5::vector, $6)`,
						[
							orgId,
							document.document_id,
							line,
							document.rules[i],
							JSON.stringify(vectors[i]),
							EMBEDDING_MODEL,
						],
					);
				}
				console.log(
					`Loaded ${document.rules.length} passage(s) for ${company.name}: ${document.title}`,
				);
			}

			// Reset the company for the next transaction.
			await client.query("SELECT set_config('app.tenant_id', '', true)");
		}

		await client.query("COMMIT");
		const counts = {};
		for (const [orgId] of companies) {
			const { rows } = await client.query(
				"SELECT count(*)::int AS n FROM policy_passages WHERE org_id = $1",
				[orgId],
			);
			counts[orgId] = rows[0]?.n ?? 0;
		}
		console.log("Loaded policy passages:", counts);
	} catch (error) {
		await client.query("ROLLBACK").catch(() => undefined);
		throw error;
	} finally {
		await client.end().catch(() => undefined);
	}
}

main().catch((error) => {
	console.error(error.message);
	process.exit(1);
});
