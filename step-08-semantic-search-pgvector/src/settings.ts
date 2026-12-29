import type { McpRequestContext } from "@modelcontextprotocol/server";
import { forTenant } from "./db.ts";
import { getTenant, tenantKey, type TenantContext } from "./tenant.ts";

export type CompanySettings = {
	currency: string;
	fiscalYearStart: string;
	salesThreshold: number;
};

export type SettingsPatch = {
	currency?: string;
	fiscalYearStart?: string;
	salesThreshold?: number;
};

// Minimal KV surface so this module compiles without the generated `Env` types
// (the cf `cf workers types` step produces them). The binding is provided by
// cloudflare.config.ts as `SETTINGS_KV`.
interface KVNamespaceLike {
	get(key: string, type: "json"): Promise<unknown>;
	put(key: string, value: string): Promise<void>;
	delete(key: string): Promise<boolean>;
}

export type SettingsEnv = {
	SETTINGS_KV?: KVNamespaceLike;
};

function kv(env: SettingsEnv): KVNamespaceLike | undefined {
	return env.SETTINGS_KV as KVNamespaceLike | undefined;
}

/**
 * Read the caller's company settings. Cached in Workers KV under
 * tenantKey(ctx, "settings") = org:<orgId>:settings; on a KV miss the value is
 * read from Neon inside a tenant-scoped transaction (RLS) and written back to
 * KV. On a KV miss and no row in Neon, a default row is created for the
 * company (first read after onboarding).
 */
export async function getCompanySettings(
	ctx: McpRequestContext,
	kv: KVNamespaceLike | undefined,
	connectionString: string,
): Promise<CompanySettings> {
	const tenant = getTenant(ctx);
	const key = tenantKey(ctx, "settings");

	const cached = await kv?.get(key, "json");
	if (cached && typeof cached === "object") {
		return normalize(cached as Record<string, unknown>);
	}

	const settings = await forTenant(connectionString, tenant.orgId, async (client) => {
		const { rows } = await client.query<{
			currency: string;
			fiscal_year_start: string;
			sales_threshold: string | number;
		}>(
			"SELECT currency, fiscal_year_start, sales_threshold FROM company_settings WHERE org_id = $1",
			[tenant.orgId],
		);
		if (rows[0]) {
			return {
				currency: rows[0].currency,
				fiscalYearStart: rows[0].fiscal_year_start,
				salesThreshold: Number(rows[0].sales_threshold),
			};
		}
		// First read after onboarding: create the default row for this company.
		const inserted = await client.query<{
			currency: string;
			fiscal_year_start: string;
			sales_threshold: string | number;
		}>(
			`INSERT INTO company_settings (org_id) VALUES ($1)
			 ON CONFLICT (org_id) DO UPDATE SET org_id = company_settings.org_id
			 RETURNING currency, fiscal_year_start, sales_threshold`,
			[tenant.orgId],
		);
		const row = inserted.rows[0];
		return {
			currency: row.currency,
			fiscalYearStart: row.fiscal_year_start,
			salesThreshold: Number(row.sales_threshold),
		};
	});

	await kv?.put(key, JSON.stringify(settings));
	return settings;
}

/**
 * Update the caller's company settings (admin-only is enforced by the tool
 * handler via the tenant role). Writes Neon inside a tenant-scoped transaction
 * (RLS) and clears the KV cache so the next read reloads the new value.
 */
export async function updateCompanySettings(
	ctx: McpRequestContext,
	kv: KVNamespaceLike | undefined,
	connectionString: string,
	patch: SettingsPatch,
): Promise<CompanySettings> {
	const tenant = getTenant(ctx);
	const key = tenantKey(ctx, "settings");

	const current = await getCompanySettings(ctx, kv, connectionString);
	const next: CompanySettings = {
		currency: patch.currency ?? current.currency,
		fiscalYearStart: patch.fiscalYearStart ?? current.fiscalYearStart,
		salesThreshold: patch.salesThreshold ?? current.salesThreshold,
	};

	await forTenant(connectionString, tenant.orgId, async (client) => {
		await client.query(
			`INSERT INTO company_settings (org_id, currency, fiscal_year_start, sales_threshold, updated_at)
			 VALUES ($1, $2, $3, $4, now())
			 ON CONFLICT (org_id) DO UPDATE
			 SET currency = EXCLUDED.currency,
			     fiscal_year_start = EXCLUDED.fiscal_year_start,
			     sales_threshold = EXCLUDED.sales_threshold,
			     updated_at = now()`,
			[tenant.orgId, next.currency, next.fiscalYearStart, next.salesThreshold],
		);
	});

	// Clear the cache so the next get reads the new value from Neon.
	await kv?.delete(key);
	return next;
}

function normalize(value: Record<string, unknown>): CompanySettings {
	return {
		currency: String(value.currency ?? "USD"),
		fiscalYearStart: String(value.fiscalYearStart ?? value.fiscal_year_start ?? "01-01"),
		salesThreshold: Number(value.salesThreshold ?? value.sales_threshold ?? 0),
	};
}

export type { TenantContext };
