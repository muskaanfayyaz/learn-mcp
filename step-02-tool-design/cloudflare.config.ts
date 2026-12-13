import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
	worker: {
		name: "learn-mcp-step-02",
		compatibilityDate: "2026-12-13",
		entrypoint,
		env: {
			NOTES: bindings.kv({ id: "d2f1f6e3b75144b88563a7dadf6319f8" }),
		},
	},
});
