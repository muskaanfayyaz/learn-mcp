import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vite-plus";

export default defineConfig({
	plugins: [cloudflareTest({ config: true, remoteBindings: false })],
	test: {
		include: ["test/index.test.ts", "test/auth.test.ts", "test/tenant.test.ts", "test/tenancy/tenancy-workers.test.ts"],
		// pg ships extensionless CommonJS requires the Workers test runner
		// cannot resolve unbundled; pre-bundle it with Node platform so
		// builtins (net/tls/...) stay external for nodejs_compat.
		deps: {
			optimizer: {
				ssr: {
					enabled: true,
					include: ["pg"],
					rolldownOptions: {
						external: [/^(node:)?(net|tls|fs|path|events|util|crypto|stream|buffer|url|assert|string_decoder|os|dns)(\/.*)?$/],
					},
				},
			},
		},
	},
});
