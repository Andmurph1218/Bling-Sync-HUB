import { z } from 'zod';

export const HUB_BANDS = ['full', 'high', 'medium', 'low'] as const;
export const CRE_STATES = ['ready', 'blocked', 'unscored'] as const;
export const LINK_STATES = ['linked', 'unlinked', 'attention'] as const;

const booleanQuery = z.enum(['true', 'false']).transform((value) => value === 'true').optional();
const choices = <T extends string>(values: readonly [T, ...T[]]) => z.string().max(160)
  .transform((value) => [...new Set(value.split(',').map((item) => item.trim()).filter(Boolean))])
  .pipe(z.array(z.enum(values)).max(values.length)).optional();

export const catalogFiltersSchema = z.object({
  q: z.string().trim().max(160).optional(),
  has_image: booleanQuery,
  has_ncm: booleanQuery,
  has_category: booleanQuery,
  has_sku: booleanQuery,
  has_price: booleanQuery,
  rejected: booleanQuery,
  has_listing_nuvemshop: booleanQuery,
  has_listing_mercadolivre: booleanQuery,
  hub_completeness: choices(HUB_BANDS),
  cre_nuvemshop: choices(CRE_STATES),
  cre_mercadolivre: choices(CRE_STATES),
  link_nuvemshop: choices(LINK_STATES),
  link_mercadolivre: choices(LINK_STATES),
});

export type CatalogFilters = z.infer<typeof catalogFiltersSchema>;

export function catalogFilterSql(filters: CatalogFilters, bind: (value: unknown) => string): string[] {
  const clauses: string[] = [];
  const fields: Array<[keyof CatalogFilters, string]> = [
    ['has_image', 'mp.filter_has_image'],
    ['has_ncm', "(COALESCE(trim(mp.ncm), '') <> '')"],
    ['has_category', "(COALESCE(trim(mp.erp_category_id), '') <> '')"],
    ['has_sku', "(COALESCE(trim(mp.erp_sku), '') <> '')"],
    ['has_price', '(COALESCE(mp.filter_price, 0) > 0)'],
    ['rejected', 'mp.filter_rejected'],
    ['has_listing_nuvemshop', 'mp.filter_listing_ns'],
    ['has_listing_mercadolivre', 'mp.filter_listing_ml'],
  ];
  for (const [key, expression] of fields) {
    if (typeof filters[key] === 'boolean') clauses.push(`${expression} = ${bind(filters[key])}`);
  }
  if (filters.hub_completeness?.length) {
    const ranges = {
      full: 'mp.filter_hub_percent = 100',
      high: '(mp.filter_hub_percent >= 80 AND mp.filter_hub_percent < 100)',
      medium: '(mp.filter_hub_percent >= 50 AND mp.filter_hub_percent < 80)',
      low: 'mp.filter_hub_percent < 50',
    };
    clauses.push(`(${filters.hub_completeness.map((band) => ranges[band]).join(' OR ')})`);
  }
  for (const [channel, suffix] of [['nuvemshop', 'ns'], ['mercadolivre', 'ml']] as const) {
    const cre = filters[`cre_${channel}`];
    if (cre?.length) {
      const score = `mp.filter_score_${suffix}`;
      const states = { ready: `${score} >= 80`, blocked: `${score} < 80`, unscored: `${score} IS NULL` };
      clauses.push(`(${cre.map((state) => states[state]).join(' OR ')})`);
    }
    const links = filters[`link_${channel}`];
    if (links?.length) {
      const linked = `mp.filter_linked_${suffix}`;
      const states = {
        linked,
        unlinked: `NOT ${linked}`,
        attention: `(${linked} AND (mp.filter_hub_${suffix} < 100 OR mp.filter_score_${suffix} < 80 OR NOT mp.filter_has_seller OR mp.filter_existing_${suffix}))`,
      };
      clauses.push(`(${links.map((state) => states[state]).join(' OR ')})`);
    }
  }
  return clauses;
}
