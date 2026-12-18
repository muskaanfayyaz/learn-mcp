import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
	worker: {
		name: "learn-mcp-step-05",
		compatibilityDate: "2026-12-14",
		entrypoint,
		env: {
			AUTH_DB: bindings.d1({
				id: "23f3d46b-a64c-4e55-9f31-431c0844ba88",
				name: "learn-mcp-step-05-auth",
			}),
			BETTER_AUTH_URL: bindings.text("https://learn-mcp-step-05.muskaan-fayyaz.workers.dev"),
			BETTER_AUTH_SECRET: bindings.secret(),
			DATABASE_URL: bindings.secret(),
		},
	},
});
