import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
	worker: {
		name: "learn-mcp-step-04",
		compatibilityDate: "2026-12-14",
		entrypoint,
		env: {
			NOTES: bindings.kv({ id: "309d2b15e58041a8942bb45c904698db" }),
			AUTH_DB: bindings.d1({
				id: "e8c60982-8439-40b6-a2d4-2f2316c792ad",
				name: "learn-mcp-step-04-auth",
			}),
			BETTER_AUTH_URL: bindings.text("https://learn-mcp-step-04.muskaan-fayyaz.workers.dev"),
			BETTER_AUTH_SECRET: bindings.secret(),
		},
	},
});
