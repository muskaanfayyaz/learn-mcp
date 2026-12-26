import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
	worker: {
		name: "learn-mcp-step-07",
		compatibilityDate: "2026-12-22",
		entrypoint,
		env: {
			AUTH_DB: bindings.d1({
				id: "812f9ab1-bf29-48b1-a609-a9d065b349d9",
				name: "learn-mcp-step-07-auth",
			}),
			BETTER_AUTH_URL: bindings.text("https://learn-mcp-step-07.muskaan-fayyaz.workers.dev"),
			BETTER_AUTH_SECRET: bindings.secret(),
			DATABASE_URL: bindings.secret(),
			// Hyperdrive bindings (query caching off). Replace the placeholder IDs
			// with the IDs the learner gets from `cf hyperdrive create`, and the
			// dev connectionStrings with the unpooled Neon hosts:
			//   SHARED_HYPERDRIVE      -> the step-07 Neon branch (shared tier)
			//   ENTERPRISE_HYPERDRIVE  -> the dedicated enterprise Neon database
			// The tenant router (src/db.ts getTenantConnectionString) picks by the
			// tenant's databaseBinding and falls back to DATABASE_URL when unset.
			// dev connectionStrings use valid dummy URLs so the test worker boots;
			// production binds the real Hyperdrive IDs (hand step).
			// Per-company settings cache (Workers KV), written under
			// tenantKey(ctx, "settings") = org:<orgId>:settings. Replace the
			// placeholder namespace ID with the KV namespace the learner creates.
			SETTINGS_KV: bindings.kv({ id: "c12d5629dea340e2ac26dec1ed1c1488" }),
			SHARED_HYPERDRIVE: bindings.hyperdrive({
				id: "7ad445e785754fc6b12140b8be39c458",
				dev: { connectionString: "postgresql://learn_mcp_step_07_app:Step07App%212026%23mH3vT7pQ@ep-odd-art-bejifubi.c-9.us-east-2.aws.neon.tech/neondb?sslmode=require" },
			}),
			ENTERPRISE_HYPERDRIVE: bindings.hyperdrive({
				id: "09f2948b7259442e8a4c5ea4394a38d1",
				dev: { connectionString: "postgresql://learn_mcp_step_07_app:Step07App%212026%23mH3vT7pQ@ep-square-tooth-bnl67yvu.c-10.us-east-2.aws.neon.tech/neondb?sslmode=require" },
			}),
		},
	},
});
