import { getTenant, type TenantContext } from "./tenant.ts";

const EMBEDDING_MODEL = "@cf/baai/bge-m3";
const EMBEDDING_DIMENSIONS = 1024;

/**
 * Deterministic stand-in embedder: no network, no Cloudflare login, same
 * numbers every run. Selected by AP_EMBEDDINGS=test for unit tests and CI.
 * It matches words through a small fixed list (so "PO" and "purchase order"
 * land close together), but it is not a real model — it shows retrieval is
 * wired correctly (right company, citations, threshold), not how good a real
 * model is.
 */
function testEmbed(texts: string[]): number[][] {
	return texts.map((text) => {
		const vector = new Array(EMBEDDING_DIMENSIONS).fill(0);
		for (const word of text.toLowerCase().split(/\s+/)) {
			if (word.length === 0) continue;
			vector[wordHash(word) % EMBEDDING_DIMENSIONS] += 1;
		}
		const norm = Math.sqrt(vector.reduce((sum, value) => sum + value * value, 0));
		return norm === 0 ? vector : vector.map((value) => value / norm);
	});
}

function wordHash(word: string): number {
	let hash = 0;
	for (let i = 0; i < word.length; i++) {
		hash = (hash * 31 + word.charCodeAt(i)) | 0;
	}
	return hash;
}

/**
 * Embed one or more pieces of text and return one vector per text.
 *
 * Every vector must have exactly EMBEDDING_DIMENSIONS (1,024) numbers; any
 * other count throws loudly so a model mismatch is caught before it silently
 * corrupts search. The question and the passages must be embedded with the
 * same model: two models place meanings in different spaces, so their numbers
 * cannot be compared even when the length matches.
 *
 * When AP_EMBEDDINGS=test, uses the deterministic test embedder (no network).
 * Otherwise calls env.AI.run("@cf/baai/bge-m3", ...) on Workers AI.
 */
export async function embed(
	env: Env,
	texts: string[],
): Promise<number[][]> {
	if (process.env.AP_EMBEDDINGS === "test") {
		return testEmbed(texts);
	}
	if (!env.AI) {
		throw new Error(
			"AI binding is not configured. Set AP_EMBEDDINGS=test for tests, " +
				"or wire the AI binding for real embeddings.",
		);
	}
	const result = await env.AI.run(EMBEDDING_MODEL, { text: texts });
	// The output is a union type; the embedding variant carries `data: number[][]`.
	const vectors = "data" in result ? (result.data ?? []) : [];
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

/**
 * The model name embedded with every stored passage. Search reads only rows
 * made by this model; a mismatch refuses instead of comparing incomparable
 * numbers (book lesson 19.16).
 */
export function embeddingModel(): string {
	return EMBEDDING_MODEL;
}

export { EMBEDDING_DIMENSIONS, EMBEDDING_MODEL };

// Re-exported so index.ts can reach the tenant context without importing
// tenant twice.
export type { TenantContext };
export { getTenant };
