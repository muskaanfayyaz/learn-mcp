// Reset the recorded checksum for a migration version on one or all tenant
// databases to the CURRENT on-disk file's hash, WITHOUT re-running the DDL.
// Use only when the migration's effect is already applied and the on-disk file
// is the intended content (e.g. 0005 whose RLS is live). Then `db:migrate:all`
// proceeds to the newer migrations.
//
// Usage:
//   node --env-file=.dev.vars scripts/fix-checksum.mjs            # all targets in MIGRATION_DATABASE_URLS
//   node --env-file=.dev.vars scripts/fix-checksum.mjs 0005       # specific version (default 0005)
import pg from "pg";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";

const MIGRATIONS_DIR = path.join(process.cwd(), "db", "migrations");
const version = process.argv[2] ?? "0005";

const migrationFile = readdirSync(MIGRATIONS_DIR).find((f) => f.startsWith(`${version}_`));
if (!migrationFile) {
	console.error(`No migration file starting with ${version}_ in ${MIGRATIONS_DIR}`);
	process.exit(1);
}
const checksum = createHash("sha256")
	.update(readFileSync(path.join(MIGRATIONS_DIR, migrationFile), "utf8"))
	.digest("hex");
console.log(`${migrationFile} current sha256: ${checksum}`);

const urls = (process.env.MIGRATION_DATABASE_URLS ?? "")
	.split(/[,\r\n]+/)
	.map((s) => s.trim())
	.filter(Boolean);
if (urls.length === 0) {
	console.error("MIGRATION_DATABASE_URLS not set (comma/newline separated).");
	process.exit(1);
}

for (const [i, connectionString] of urls.entries()) {
	const client = new pg.Client({ connectionString });
	client.on("error", (e) => console.error("client error:", e.message));
	await client.connect();
	let hasTable = true;
	try {
		await client.query("SELECT 1 FROM schema_migrations LIMIT 1");
	} catch {
		hasTable = false;
	}
	if (!hasTable) {
		console.log(`target[${i}]: no schema_migrations table (empty/new database) — will be migrated from scratch by db:migrate:all.`);
		await client.end().catch(() => undefined);
		continue;
	}
	const { rows } = await client.query(
		"SELECT version, checksum FROM schema_migrations WHERE version = $1",
		[version],
	);
	if (rows.length === 0) {
		console.log(`target[${i}]: no ${version} row recorded (nothing to fix).`);
	} else if (rows[0].checksum === checksum) {
		console.log(`target[${i}]: ${version} already records the current checksum.`);
	} else {
		await client.query("UPDATE schema_migrations SET checksum = $1 WHERE version = $2", [
			checksum,
			version,
		]);
		console.log(
			`target[${i}]: ${version} checksum ${rows[0].checksum} -> ${checksum} (record only; DDL not re-run)`,
		);
	}
	await client.end().catch(() => undefined);
}