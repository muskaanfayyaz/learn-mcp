import { defineConfig } from "vite-plus";

// Node-environment config for database integration tests (test/sales-db.test.ts).
// pg needs raw TCP sockets, which the Workers test pool sandbox cannot open,
// so these run in Node against the dev Neon branch. Workers-runtime tests
// stay in vitest.config.ts and are excluded from this config.
export default defineConfig({
	test: {
		environment: "node",
		include: ["test/sales-db.test.ts", "test/tenancy/tenancy-neon.test.ts", "test/retrieval.test.ts"],
	},
});
