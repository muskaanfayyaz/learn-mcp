import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
	worker: {
		name: "learn-mcp-step-06",
		compatibilityDate: "2026-12-20",
		entrypoint,
		env: {
			AUTH_DB: bindings.d1({
				id: "812f9ab1-bf29-48b1-a609-a9d065b349d9",
				name: "learn-mcp-step-06-auth",
			}),
			BETTER_AUTH_URL: bindings.text("https://learn-mcp-step-06.muskaan-fayyaz.workers.dev"),
			BETTER_AUTH_SECRET: bindings.secret(),
			DATABASE_URL: bindings.secret(),
		},
	},
});
