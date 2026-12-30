#!/usr/bin/env node
/**
 * Numbered SQL migration runner for the Neon business database.
 *
 * Lives in this project on purpose: the SQL is reviewed in git, and every
 * database (dev, step-06, the owned test database, later steps' branches)
 * reaches the same schema by running this one command. Applied migrations
 * are recorded in the schema_migrations table and are never edited
 * afterwards — a checksum mismatch fails the run. New changes are new
 * numbered files in db/migrations/.
 *
 * Connection: MIGRATION_DATABASE_URLS (newline-separated, one per tenant
 * database) when --all is passed, so the same numbered migrations are applied
 * to every tenant database (shared and each enterprise). Otherwise
 * MIGRATION_DATABASE_URL when set (one-off run against a specific branch,
 * e.g. step-06), else DATABASE_URL_UNPOOLED (direct endpoint, pooling off)
 * because the runner holds a session-level advisory lock and runs DDL in
 * transactions; the Worker uses the pooled DATABASE_URL instead.
 * Falls back to TEST_DATABASE_URL, then DATABASE_URL, for test databases.
 * The password is never printed; only host, database and role are shown.
 *
 * Usage:
 *   node --env-file=.dev.vars scripts/migrate.mjs           apply pending
 *   node --env-file=.dev.vars scripts/migrate.mjs --status  list only
 *   node --env-file=.dev.vars scripts/migrate.mjs --all     migrate every tenant DB
 *
 * Tenant scoping: every migration runs inside a transaction that also sets
 * `app.tenant_id` (from MIGRATION_TENANT_ID, default `demo-org`) via
 * set_config(..., true). RLS is FORCED on every business table (0005), so
 * even the table-owner migration role cannot see or write business rows
 * unless the company is set for the transaction — the same rule the Worker
 * enforces via forTenant (book lesson 19.8).
 */
import { createHash } from "node:crypto";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";

const { Client } = pg;
const MIGRATIONS_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "db", "migrations");
const LOCK_KEY = 727_272;
const statusOnly = process.argv.includes("--status");
const allTargets = process.argv.includes("--all");

function pickTargets() {
	// --all: migrate every tenant database listed in MIGRATION_DATABASE_URLS
	// (comma- and/or newline-separated: one per database, order shared then
	// enterprise). A comma keeps PowerShell one-liners simple; URLs contain no commas.
	if (allTargets) {
		const list = (process.env.MIGRATION_DATABASE_URLS ?? "")
			.split(/[\r\n,]+/)
			.map((line) => line.trim())
			.filter(Boolean);
		if (list.length === 0) {
			console.error("--all needs MIGRATION_DATABASE_URLS (newline-separated connection strings).");
			process.exit(1);
		}
		return list.map((value, index) => ({ name: `MIGRATION_DATABASE_URLS[${index}]`, value }));
	}
	for (const name of ["MIGRATION_DATABASE_URL", "DATABASE_URL_UNPOOLED", "TEST_DATABASE_URL", "DATABASE_URL"]) {
		if (process.env[name]) return [{ name, value: process.env[name] }];
	}
	return [];
}

function describeTarget(connectionString) {
	try {
		const url = new URL(connectionString);
		return `host=${url.hostname} database=${url.pathname.replace(/^\//, "")} role=${url.username}`;
	} catch {
		return "host=<unparseable connection string>";
	}
}

async function loadMigrations() {
	const files = (await readdir(MIGRATIONS_DIR))
		.filter((file) => /^\d+.*\.sql$/.test(file))
		.sort();
	const migrations = [];
	for (const file of files) {
		const sql = await readFile(path.join(MIGRATIONS_DIR, file), "utf8");
		migrations.push({
			version: file.slice(0, file.indexOf("_")),
			name: file,
			sql,
			checksum: createHash("sha256").update(sql).digest("hex"),
		});
	}
	return migrations;
}

async function migrateOne(connectionString, envName, migrations) {
	console.log(`Migration target (${envName}): ${describeTarget(connectionString)}`);

	const client = new Client({ connectionString });
	client.on("error", (error) => {
		console.error("Postgres client error:", error.message);
	});

	try {
		await client.connect();

		// Pre-flight: migrations run DDL (CREATE TABLE/GRANT), so they must
		// connect as the Neon OWNER (neondb_owner), not the least-privilege
		// connector role (learn_mcp_step_NN_readwrite), which has DML but no
		// CREATE on schema public. Fail with a clear hint before any DDL.
		const { rows: roleRows } = await client.query(
			"SELECT current_user AS role, has_schema_privilege(current_user, 'public', 'CREATE') AS can_create_public",
		);
		const role = roleRows[0]?.role ?? "?";
		if (!roleRows[0]?.can_create_public) {
			throw new Error(
				`Connected as "${role}", which cannot run DDL (no CREATE on schema public). ` +
					"Migrations must run as the Neon OWNER (neondb_owner) using the OWNER unpooled connection string, " +
					"not the connector role (learn_mcp_step_09_readwrite). Update MIGRATION_DATABASE_URLS in .dev.vars to the owner URLs.",
			);
		}
		console.log(`Connected as owner role: ${role}`);

		await client.query("SELECT pg_advisory_lock($1)", [LOCK_KEY]);
		try {
			await client.query(`
				CREATE TABLE IF NOT EXISTS schema_migrations (
					version TEXT PRIMARY KEY,
					name TEXT NOT NULL,
					checksum TEXT NOT NULL,
					applied_at TIMESTAMPTZ NOT NULL DEFAULT now()
				)
			`);
			const { rows: applied } = await client.query(
				"SELECT version, name, checksum FROM schema_migrations ORDER BY version",
			);
			const appliedByVersion = new Map(applied.map((row) => [row.version, row]));

			for (const row of applied) {
				const onDisk = migrations.find((m) => m.version === row.version);
				if (!onDisk) {
					throw new Error(`Database has applied migration ${row.version} (${row.name}) that is missing on disk.`);
				}
				if (onDisk.checksum !== row.checksum) {
					throw new Error(
						`Migration ${row.name} was edited after being applied (checksum mismatch). Add a new numbered migration instead.`,
					);
				}
			}

			const pending = migrations.filter((m) => !appliedByVersion.has(m.version));
			for (const migration of migrations) {
				console.log(`${appliedByVersion.has(migration.version) ? "applied " : "pending "} ${migration.name}`);
			}
			if (statusOnly) return;
			if (pending.length === 0) {
				console.log("No pending migrations.");
				return;
			}

			for (const migration of pending) {
				console.log(`Applying ${migration.name} ...`);
				try {
					await client.query("BEGIN");
					// Set the company for this transaction so FORCED RLS
					// (0005) lets the owner role see/write business rows.
					await client.query("SELECT set_config('app.tenant_id', $1, true)", [
						process.env.MIGRATION_TENANT_ID ?? "demo-org",
					]);
					await client.query(migration.sql);
					await client.query(
						"INSERT INTO schema_migrations (version, name, checksum) VALUES ($1, $2, $3)",
						[migration.version, migration.name, migration.checksum],
					);
					await client.query("COMMIT");
					console.log(`Applied  ${migration.name}`);
				} catch (error) {
					await client.query("ROLLBACK").catch(() => undefined);
					throw new Error(`Migration ${migration.name} failed and was rolled back: ${error.message}`);
				}
			}
		} finally {
			await client.query("SELECT pg_advisory_unlock($1)", [LOCK_KEY]).catch(() => undefined);
		}
	} finally {
		await client.end().catch(() => undefined);
	}
}

async function main() {
	const targets = pickTargets();
	if (targets.length === 0) {
		console.error(
			"No database connection string found. Set DATABASE_URL_UNPOOLED or MIGRATION_DATABASE_URLS (see .dev.vars.example); the value is never printed.",
		);
		process.exit(1);
	}

	const migrations = await loadMigrations();
	for (const target of targets) {
		await migrateOne(target.value, target.name, migrations);
	}
}

main().catch((error) => {
	console.error(error.message);
	process.exit(1);
});
