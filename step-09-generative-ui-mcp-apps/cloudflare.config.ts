import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
		worker: {
			name: "learn-mcp-step-09",
			compatibilityDate: "2026-12-30",
			entrypoint,
			env: {
				AUTH_DB: bindings.d1({
					id: "dd9e08ce-bba8-4c66-88c3-4c1852b737cf",
					name: "learn-mcp-step-09-auth",
				}),
				BETTER_AUTH_URL: bindings.text("https://learn-mcp-step-09.muskaan-fayyaz.workers.dev"),
				BETTER_AUTH_SECRET: bindings.secret(),
				DATABASE_URL: bindings.secret(),
				// Hyperdrive bindings (query caching off). Replace the placeholder IDs
				// with the IDs the learner gets from `cf hyperdrive create`, and the
				// dev connectionStrings with the unpooled Neon hosts:
				//   SHARED_HYPERDRIVE      -> the step-08 Neon branch (shared tier)
				//   ENTERPRISE_HYPERDRIVE  -> the dedicated enterprise Neon database
				// The tenant router (src/db.ts getTenantConnectionString) picks by the
				// tenant's databaseBinding and falls back to DATABASE_URL when unset.
				// dev connectionStrings use valid dummy URLs so the test worker boots;
				// production binds the real Hyperdrive IDs (hand step).
				// Per-company settings cache (Workers KV), written under
				// tenantKey(ctx, "settings") = org:<orgId>:settings. Replace the
				// placeholder namespace ID with the KV namespace the learner creates.
				SETTINGS_KV: bindings.kv({ id: "2d77b87abcb343adba29107a44f7abb8" }),
				// Workers AI binding for embeddings (@cf/baai/bge-m3, 1,024
				// dimensions). The binding name is the property key (`AI`).
				AI: bindings.ai(),
				SHARED_HYPERDRIVE: bindings.hyperdrive({
					id: "f814af69666b48cd9ae1c1a4262d1443",
					dev: { connectionString: "postgresql://learn_mcp_step_08_app:Step09App%212026%23mH3vT7pQ@ep-ancient-hill-ber4uhck.c-9.us-east-2.aws.neon.tech/neondb?sslmode=require" },
				}),
				ENTERPRISE_HYPERDRIVE: bindings.hyperdrive({
					id: "bfb672bfebaa4f9bae29a9c770583b5b",
					dev: { connectionString: "postgresql://learn_mcp_step_08_app:Step09App%212026%23mH3vT7pQ@ep-winter-dust-bellw4bn.c-9.us-east-2.aws.neon.tech/neondb?sslmode=require" },
				}),
			},
		},
});
