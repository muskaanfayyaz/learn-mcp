import { DatabaseSync } from "node:sqlite";
import { betterAuth } from "better-auth";
import { buildAuthOptions } from "./src/auth.ts";

/**
 * Node-only Better Auth entrypoint used by `npx auth generate` so the CLI can
 * compile SQLite/D1 SQL migrations without requiring a live Cloudflare Worker runtime.
 */
export const auth = betterAuth(
	buildAuthOptions({
		database: new DatabaseSync(":memory:"),
		baseURL: "http://localhost:8787",
		secret: "cli-schema-generation-placeholder-secret",
	}),
);
