import type { AppEnv } from "./auth";
import { forTenant } from "./db";
import { tenantKey, type TenantContext } from "./tenant";

/**
 * Per-company settings stored in Neon under row-level security (migration
 * 009) and cached in Workers KV under a tenant-scoped key. One write path:
 * updateCompanySettings is the only writer, and it clears the cache, so a
 * cached entry can never be staler than the row.
 */
export interface CompanySettings {
  currency: string;
  fiscalYearStart: string;
  salesThreshold: number;
}

export const DEFAULT_COMPANY_SETTINGS: CompanySettings = {
  currency: "USD",
  fiscalYearStart: "01-01",
  salesThreshold: 0,
};

interface SettingsRow {
  currency: string;
  fiscalYearStart: string;
  salesThreshold: number;
}

const SELECT_SETTINGS = `
  SELECT currency,
         fiscal_year_start AS "fiscalYearStart",
         sales_threshold::float8 AS "salesThreshold"
  FROM public.company_settings
  WHERE org_id = $1;
`;

/**
 * Read the company's settings: Workers KV first (keyed org:<orgId>:settings,
 * so companies never share an entry), Neon on a miss, then fill the cache.
 */
export async function getCompanySettings(
  env: AppEnv,
  databaseUrl: string,
  tenant: TenantContext,
): Promise<CompanySettings> {
  const cacheKey = tenantKey(tenant, "settings");
  const cached = await env.SETTINGS_KV.get<CompanySettings>(cacheKey, "json");
  if (cached) {
    return cached;
  }

  const rows = await forTenant(databaseUrl, tenant.orgId, async (client) => {
    const res = await client.query<SettingsRow>(SELECT_SETTINGS, [tenant.orgId]);
    return res.rows;
  });

  // No row yet: the company has never saved settings, so start at defaults.
  const settings = rows[0] ?? DEFAULT_COMPANY_SETTINGS;
  await env.SETTINGS_KV.put(cacheKey, JSON.stringify(settings));
  return settings;
}

/**
 * Apply a partial update (any subset of the three fields) in one SQL
 * statement — no read-modify-write race — then clear the KV entry so the
 * next read repopulates it. RLS checks the row belongs to this company.
 */
export async function updateCompanySettings(
  env: AppEnv,
  databaseUrl: string,
  tenant: TenantContext,
  patch: Partial<CompanySettings>,
): Promise<CompanySettings> {
  const rows = await forTenant(databaseUrl, tenant.orgId, async (client) => {
    const res = await client.query<SettingsRow>(
      `
      INSERT INTO public.company_settings (org_id, currency, fiscal_year_start, sales_threshold)
      VALUES ($1, COALESCE($2, 'USD'), COALESCE($3, '01-01'), COALESCE($4, 0))
      ON CONFLICT (org_id) DO UPDATE SET
        currency = COALESCE($2, public.company_settings.currency),
        fiscal_year_start = COALESCE($3, public.company_settings.fiscal_year_start),
        sales_threshold = COALESCE($4, public.company_settings.sales_threshold),
        updated_at = now()
      RETURNING currency,
                fiscal_year_start AS "fiscalYearStart",
                sales_threshold::float8 AS "salesThreshold";
      `,
      [tenant.orgId, patch.currency ?? null, patch.fiscalYearStart ?? null, patch.salesThreshold ?? null],
    );
    return res.rows;
  });

  const settings = rows[0]!;
  await env.SETTINGS_KV.delete(tenantKey(tenant, "settings"));
  return settings;
}
