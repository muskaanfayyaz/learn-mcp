#!/usr/bin/env node
/**
 * Retrieval eval: run the question set in evals/retrieval.json against the
 * company's passages and report:
 *   - found-in-the-top-three: for answerable questions, how often the
 *     expected passage is among the first three returned.
 *   - abstained when it should: for off-topic questions, how often the tool
 *     abstained (no passage above the threshold).
 *
 * The eval runs as the Neon owner (FORCED RLS, so set_config per company).
 * Embeddings use the real model by default (WORKERS_AI_API_TOKEN +
 * CLOUDFLARE_ACCOUNT_ID) or the deterministic test embedder when
 * AP_EMBEDDINGS=test (CI, no network).
 *
 * Usage:
 *   AP_EMBEDDINGS=test DATABASE_URL_UNPOOLED=<owner url> node scripts/eval-retrieval.mjs
 *   WORKERS_AI_API_TOKEN=<token> CLOUDFLARE_ACCOUNT_ID=<id> \
 *     DATABASE_URL_UNPOOLED=<owner url> node scripts/eval-retrieval.mjs
 *
 * Exit code 1 if either measure drops below 100%.
 */
import pg from "pg";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const { Client } = pg;
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const EVAL_FILE = path.join(__dirname, "..", "evals", "retrieval.json");
const EMBEDDING_MODEL = "@cf/baai/bge-m3";
const EMBEDDING_DIMENSIONS = 1024;
const THRESHOLD = process.env.AP_EMBEDDINGS === "test" ? 0.3 : 0.5;

function pickConnectionString() {
	for (const name of [
		"DATABASE_URL_UNPOOLED",
		"TEST_DATABASE_URL",
		"DATABASE_URL",
	]) {
		if (process.env[name]) return process.env[name];
	}
	return null;
}

function testEmbed(text) {
	const vector = new Array(EMBEDDING_DIMENSIONS).fill(0);
	for (const word of text.toLowerCase().split(/\s+/)) {
		if (word.length === 0) continue;
		let hash = 0;
		for (let i = 0; i < word.length; i++) {
			hash = (hash * 31 + word.charCodeAt(i)) | 0;
		}
		vector[Math.abs(hash) % EMBEDDING_DIMENSIONS] += 1;
	}
	const norm = Math.sqrt(vector.reduce((s, v) => s + v * v, 0));
	return norm === 0 ? vector : vector.map((v) => v / norm);
}

async function embedText(text) {
	if (process.env.AP_EMBEDDINGS === "test") {
		return testEmbed(text);
	}
	const accountId = process.env.CLOUDFLARE_ACCOUNT_ID;
	const token = process.env.WORKERS_AI_API_TOKEN;
	if (!accountId || !token) {
		throw new Error(
			"Set CLOUDFLARE_ACCOUNT_ID and WORKERS_AI_API_TOKEN, or AP_EMBEDDINGS=test.",
		);
	}
	const url =
		"https://api.cloudflare.com/client/v4/accounts/" +
		accountId +
		"/ai/run/" +
		EMBEDDING_MODEL;
	const response = await fetch(url, {
		method: "POST",
		headers: {
			Authorization: `Bearer ${token}`,
			"Content-Type": "application/json",
		},
		body: JSON.stringify({ text: [text] }),
	});
	if (!response.ok) {
		const body = await response.text().catch(() => "");
		throw new Error(`Workers AI embed failed (${response.status}): ${body}`);
	}
	const json = await response.json();
	if (!json.success) {
		throw new Error(
			`Workers AI embed error: ${JSON.stringify(json.errors)}`,
		);
	}
const raw = json.result?.data ?? [];
	let vector;
	if (raw.length > 0 && Array.isArray(raw[0])) {
		vector = raw[0];
	} else {
		vector = raw;
	}
	if (!vector || vector.length !== EMBEDDING_DIMENSIONS) {
		throw new Error(
			`Embedding returned ${vector == null ? "missing" : vector.length} dimensions; expected ${EMBEDDING_DIMENSIONS}.`,
		);
	}
	return vector;
}

async function search(client, orgId, question) {
	await client.query("BEGIN");
	await client.query("SELECT set_config('app.tenant_id', $1, true)", [orgId]);
	const vector = await embedText(question);
	const { rows } = await client.query(
		`SELECT p.document_id, p.line, p.content,
		        1 - (p.embedding <=> $1::vector) AS similarity
		   FROM policy_passages p
		   JOIN policy_documents d
		     ON d.org_id = p.org_id AND d.document_id = p.document_id
		  WHERE p.org_id = $2
		    AND p.embedding_model = $3
		    AND d.counts = true
		  ORDER BY p.embedding <=> $1::vector
		  LIMIT 3`,
		[JSON.stringify(vector), orgId, EMBEDDING_MODEL],
	);
	await client.query("COMMIT");
	return rows.map((r) => ({
		document: r.document_id,
		line: r.line,
		content: r.content,
		similarity: Number(r.similarity),
	}));
}

async function main() {
	const connectionString = pickConnectionString();
	if (!connectionString) {
		console.error(
			"No database connection string found. Set DATABASE_URL_UNPOOLED.",
		);
		process.exit(1);
	}

	const questions = JSON.parse(await readFile(EVAL_FILE, "utf8"));
	const client = new Client({ connectionString });
	client.on("error", (e) => console.error("Postgres client error:", e.message));

	try {
		await client.connect();
		const { rows: roleRows } = await client.query(
			"SELECT current_user AS role, has_table_privilege(current_user, 'policy_passages', 'SELECT') AS can_select",
		);
		if (!roleRows[0]?.can_select) {
			throw new Error(
				`Connected as "${roleRows[0]?.role}", which cannot SELECT policy_passages. Use the owner URL.`,
			);
		}

		let found = 0;
		let foundTotal = 0;
		let abstained = 0;
		let abstainTotal = 0;

		console.log(
			`Threshold: ${THRESHOLD}  Embedder: ${process.env.AP_EMBEDDINGS === "test" ? "test-lexicon-v1" : "bge-m3 (real)"}`,
		);
		console.log("");

		for (const q of questions) {
			const results = await search(client, q.company, q.question);
			const topSimilarity = results[0]?.similarity ?? 0;
			const isAbstain = topSimilarity < THRESHOLD || results.length === 0;

			if (q.expected === "abstain") {
				abstainTotal++;
				if (isAbstain) {
					abstained++;
					console.log(`  PASS  ${q.company}: "${q.question}" -> abstained (${topSimilarity.toFixed(3)})`);
				} else {
					console.log(
						`  FAIL  ${q.company}: "${q.question}" -> should abstain but got ${results[0].document}:${results[0].line} (${topSimilarity.toFixed(3)})`,
					);
				}
			} else {
				foundTotal++;
				const hit = results.some(
					(r) =>
						r.document === q.expected.document && r.line === q.expected.line,
				);
				if (hit) {
					found++;
					const rank = results.findIndex(
						(r) => r.document === q.expected.document && r.line === q.expected.line,
					) + 1;
					console.log(
						`  PASS  ${q.company}: "${q.question}" -> found at rank ${rank}`,
					);
				} else {
					console.log(
						`  FAIL  ${q.company}: "${q.question}" -> expected ${q.expected.document}:${q.expected.line}, got ${results.map((r) => `${r.document}:${r.line}`).join(", ")}`,
					);
				}
			}
		}

		console.log("");
		console.log(
			`Found in top three:  ${found} / ${foundTotal}  (${foundTotal ? ((found / foundTotal) * 100).toFixed(0) : 0}%)`,
		);
		console.log(
			`Abstained when it should:  ${abstained} / ${abstainTotal}  (${abstainTotal ? ((abstained / abstainTotal) * 100).toFixed(0) : 0}%)`,
		);

		if (found < foundTotal || abstained < abstainTotal) {
			process.exit(1);
		}
	} catch (error) {
		console.error(error.message);
		process.exit(1);
	} finally {
		await client.end().catch(() => undefined);
	}
}

main();
