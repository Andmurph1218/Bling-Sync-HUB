import fs from 'node:fs';
import path from 'node:path';
import { PoolClient } from 'pg';
import { query } from '../db/pool.js';
import { mappedCategorySql, resolveProductCategories } from '../services/category-resolver.service.js';
import { getPublicBaseUrl } from '../config/public-url.js';
import { extFromImageFormat, getMediaStorageDir } from '../routes/media.js';
import {
  AttributeMapInput,
  isChannelMappingGreen,
  materializeChannelAttributes,
} from './channel-attributes.js';
import {
  CatalogChannel,
  ChecklistResult,
  evaluateCatalogChecklist,
} from './completeness.js';
import { ACTIVE_CATALOG_CHANNELS, MERCADO_LIVRE_ACTIVE } from '../config/channels.js';
import { ChannelIntegrationView, ChannelReadinessRow, ChannelReadinessView, describeChannelIntegration, describeChannelReadiness } from './integration-status.js';
import { productsWithSellerWarehouse, SELLER_PRODUCT_IDS_SQL } from './warehouse-stock.js';
import { CatalogFilters, catalogFilterSql } from './filters.js';

export type CatalogTab =
  | 'todos'
  | 'publicados'
  | 'completude'
  | 'rejeitados'
  | 'arquivados'
  | 'pendentes'
  | 'ready';

const CATALOG_TABS: CatalogTab[] = ['todos', 'ready', 'pendentes', 'publicados', 'arquivados', 'completude', 'rejeitados'];

/** Colunas ordenáveis da listagem. Valor fora da lista cai na ordenação padrão. */
export const CATALOG_SORT_COLUMNS = ['name', 'sku', 'price', 'stock', 'completeness', 'type'] as const;

export type CatalogSortBy = (typeof CATALOG_SORT_COLUMNS)[number];

export type CatalogSortOrder = 'asc' | 'desc';

/**
 * Lê `sortBy`/`sortOrder` da query. A coluna só passa pela allowlist: o texto do
 * cliente nunca chega ao `ORDER BY`. Ordem inválida vira `desc`.
 */
export function parseCatalogSort(
  sortBy: unknown,
  sortOrder: unknown
): { sortBy: CatalogSortBy | null; sortOrder: CatalogSortOrder } {
  const column = String(sortBy ?? '').trim().toLowerCase();
  return {
    sortBy: (CATALOG_SORT_COLUMNS as readonly string[]).includes(column) ? (column as CatalogSortBy) : null,
    sortOrder: String(sortOrder ?? '').trim().toLowerCase() === 'asc' ? 'asc' : 'desc',
  };
}

export interface CatalogListItem {
  id: string;
  erpId: string;
  sku: string;
  name: string | null;
  brand: string | null;
  typeLabel: string;
  formato: string;
  /** Soma de exibição (catalog_stock). Não é o valor enviado aos canais. */
  stock: number | null;
  /** Soma dos depósitos de venda; é o que vai no payload de envio. */
  publishableStock: number | null;
  price: number | null;
  promotionalPrice: number | null;
  coverUrl: string | null;
  channels: Array<{ platform: CatalogChannel; state: 'published' | 'pending' | 'rejected' | 'absent' }>;
  integrations: ChannelIntegrationView[];
  readiness: Record<CatalogChannel, ChannelReadinessView>;
  checklist: ChecklistResult;
  archived: boolean;
  published: boolean;
  rejected: boolean;
  categoryName: string | null;
}

interface FlagRow {
  id: string;
  erp_id: string;
  erp_sku: string;
  name: string | null;
  brand: string | null;
  product_format: string;
  ncm_status: string;
  ncm_fiscal_risk: boolean;
  hub_category_id: string | null;
  archived_at: Date | string | null;
  price: string | null;
  promotional_price: string | null;
  stock: string | null;
  publishable_stock: string | null;
  ean_status: string | null;
  has_cover: boolean;
  cover_url: string | null;
  published: boolean;
  rejected: boolean;
  duplicate_candidate: boolean;
  ean_required: boolean;
}

const TYPE_LABEL: Record<string, string> = {
  S: 'Simples',
  V: 'Com variações',
  E: 'Kit',
};

function num(value: string | null): number | null {
  if (value === null || value === undefined || value === '') return null;
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function whole(value: string | null): number | null {
  const parsed = num(value);
  return parsed === null ? null : Math.floor(parsed);
}

function normalizeLinkStatus(status: string): string {
  const value = status.trim().toLowerCase();
  if (value === 'vinculado') return 'linked';
  return value;
}

function linkRank(status: string): number {
  const value = normalizeLinkStatus(status);
  if (value === 'linked') return 3;
  if (value === 'sugerido') return 2;
  return 1;
}

function rememberLink(
  target: Map<string, Array<{ platform: CatalogChannel; sync_status: string }>>,
  productId: string,
  platform: CatalogChannel,
  status: string
): void {
  const syncStatus = normalizeLinkStatus(status);
  const list = target.get(productId) ?? [];
  const existing = list.find((item) => item.platform === platform);
  if (!existing) {
    list.push({ platform, sync_status: syncStatus });
    target.set(productId, list);
    return;
  }
  if (linkRank(syncStatus) > linkRank(existing.sync_status)) existing.sync_status = syncStatus;
}

interface VariantRow {
  master_product_id: string;
  erp_sku: string;
  is_default: boolean;
  updated_at: Date | string | null;
  price: string | null;
  promotional_price: string | null;
  stock: string | null;
  publishable_stock: string | null;
  ean: string | null;
  ean_status: string | null;
}

/** Variante exibida na linha: a padrão primeiro, depois a que tem preço, depois a mais recente. */
function pickDisplayVariants(rows: VariantRow[]): Map<string, VariantRow> {
  const rank = (row: VariantRow) => [
    row.is_default ? 0 : 1,
    (num(row.price) ?? 0) > 0 ? 0 : 1,
    -new Date(row.updated_at ?? 0).getTime(),
  ];
  const chosen = new Map<string, VariantRow>();
  for (const row of rows) {
    const current = chosen.get(row.master_product_id);
    if (!current) {
      chosen.set(row.master_product_id, row);
      continue;
    }
    const next = rank(row);
    const best = rank(current);
    const index = next.findIndex((value, position) => value !== best[position]);
    if (index >= 0 && next[index]! < best[index]!) chosen.set(row.master_product_id, row);
  }
  return chosen;
}

export function matchesCatalogTab(
  item: { archived: boolean; published: boolean; rejected: boolean; checklist: ChecklistResult;
    readiness?: Partial<Record<CatalogChannel, { score: number | null }>> },
  tab: CatalogTab
): boolean {
  if (tab === 'arquivados') return item.archived;
  if (item.archived) return false;
  if (tab === 'todos') return true;
  if (tab === 'publicados') return item.published;
  if (tab === 'rejeitados') return item.rejected;
  if (tab === 'completude') return !item.checklist.ready;
  if (tab === 'pendentes') return !item.checklist.ready || ACTIVE_CATALOG_CHANNELS.some(channel => {
    const score = item.readiness?.[channel]?.score;
    return typeof score === 'number' && score >= 0 && score < 80;
  });
  return item.checklist.ready;
}

const ACTIVE = `mp.catalog_status = 'active'`;
const NOT_ARCHIVED = `${ACTIVE} AND mp.archived_at IS NULL`;
const BLANK_SKU = `(mp.erp_sku IS NULL OR mp.erp_sku = '')`;
const NO_COVER = `mp.id NOT IN (SELECT master_product_id FROM product_images WHERE is_cover_eligible = true)`;
const NO_CATEGORY = `NOT (${ACTIVE_CATALOG_CHANNELS.map((channel) => mappedCategorySql('mp', channel)).join(' OR ') || 'false'})`;
const BAD_NCM = `(mp.ncm_status <> 'valid' OR mp.ncm_fiscal_risk = true)`;
const BAD_PRICE = `mp.id NOT IN (
  SELECT master_product_id FROM product_variants
  WHERE is_default = true AND price IS NOT NULL AND price > 0
)`;
const NO_STOCK = `mp.id NOT IN (
  SELECT master_product_id FROM product_variants
  WHERE is_default = true AND (catalog_stock IS NOT NULL OR stock IS NOT NULL)
)`;
const MISSING_CHANNEL = `(${ACTIVE_CATALOG_CHANNELS.map((channel) => `NOT (${mappedCategorySql('mp', channel)})`).join(' OR ')})`;
const BAD_EAN = `mp.hub_category_id IN (
  SELECT cm.hub_category_id
  FROM channel_attribute_maps am
  INNER JOIN channel_category_maps cm ON cm.id = am.channel_category_map_id
  WHERE am.required = true
    AND (am.channel_attribute_id IN ('GTIN', 'EAN', 'GTIN14') OR am.source_field = 'ean')
) AND mp.id NOT IN (
  SELECT master_product_id FROM product_variants
  WHERE is_default = true AND ean_status = 'valid'
)`;
const DUPLICATE_EAN = `mp.id IN (
  SELECT pv.master_product_id
  FROM product_variants pv
  INNER JOIN product_variants other
    ON other.ean = pv.ean AND other.master_product_id <> pv.master_product_id
  WHERE pv.ean IS NOT NULL AND pv.ean <> ''
)`;
const LINKED = `mp.id IN (SELECT master_product_id FROM platform_links WHERE sync_status = 'linked')`;
const FAILED_PUSH = `mp.id IN (SELECT master_product_id FROM push_jobs WHERE status = 'failed')`;

const GAP_SQL: Record<string, string> = {
  sku: BLANK_SKU,
  cover: NO_COVER,
  hub_category: NO_CATEGORY,
  channel_category: MISSING_CHANNEL,
  attributes: MISSING_CHANNEL,
  ean: BAD_EAN,
  ncm: BAD_NCM,
  price: BAD_PRICE,
  duplicate: DUPLICATE_EAN,
  stock: NO_STOCK,
};

const NO_DIMENSIONS = `mp.id NOT IN (
  SELECT master_product_id FROM product_variants
  WHERE is_default = true
    AND (gross_weight > 0 OR net_weight > 0)
    AND width > 0 AND height > 0 AND depth > 0
)`;
const NO_DESCRIPTION = `(mp.description IS NULL OR mp.description = '')`;

export const QUALITY_SCOPE_SQL = NOT_ARCHIVED;
export const QUALITY_GAP_SQL: Record<string, string> = {
  ...GAP_SQL,
  dimensions: NO_DIMENSIONS,
  description: NO_DESCRIPTION,
  content: `(${MISSING_CHANNEL} OR ${NO_DESCRIPTION})`,
};

function tabSql(tab: CatalogTab): string {
  if (tab === 'arquivados') return `${ACTIVE} AND mp.archived_at IS NOT NULL`;
  if (tab === 'publicados') return `${NOT_ARCHIVED} AND ${LINKED}`;
  if (tab === 'rejeitados') return `${NOT_ARCHIVED} AND ${FAILED_PUSH}`;
  if (tab === 'completude') return `${NOT_ARCHIVED} AND mp.filter_hub_percent < 100`;
  if (tab === 'ready') return `${NOT_ARCHIVED} AND mp.filter_hub_percent = 100`;
  if (tab === 'pendentes') return `${NOT_ARCHIVED} AND (mp.filter_hub_percent < 100 OR ${ACTIVE_CATALOG_CHANNELS.map((channel) => `mp.filter_score_${channel === 'nuvemshop' ? 'ns' : 'ml'} < 80`).join(' OR ')})`;
  return NOT_ARCHIVED;
}

/**
 * Variante que a linha exibe, com a mesma ordem de `pickDisplayVariants`:
 * padrão primeiro, depois a que tem preço, depois a mais recente.
 */
const DISPLAY_VARIANT_JOIN = `LEFT JOIN LATERAL (
  SELECT pv.price, pv.catalog_stock, pv.stock, pv.ean, pv.ean_status
  FROM product_variants pv
  WHERE pv.master_product_id = mp.id
  ORDER BY pv.is_default DESC, (COALESCE(pv.price, 0) > 0) DESC, pv.updated_at DESC NULLS LAST, pv.erp_sku ASC
  LIMIT 1
) dv ON true`;

/**
 * Categorias verdes no canal: existem mapas de atributo e nenhum obrigatório ficou
 * sem modo ou origem. Mesma regra de `isChannelMappingGreen`, mas sem correlação por
 * linha, para o `ORDER BY` de completude aproveitar um único subplano.
 */
function channelGreenSql(platform: CatalogChannel): string {
  const legacy = `mp.hub_category_id IN (
    SELECT cm.hub_category_id
    FROM channel_category_maps cm
    WHERE cm.platform = '${platform}'
      AND cm.id IN (
        SELECT am.channel_category_map_id
        FROM channel_attribute_maps am
        WHERE am.channel_attribute_id IS NOT NULL
          AND am.mode IS NOT NULL
          AND am.channel_attribute_name IS NOT NULL
          AND am.required IS NOT NULL
      )
      AND cm.id NOT IN (
        SELECT am.channel_category_map_id
        FROM channel_attribute_maps am
        WHERE am.required = true
          AND NOT (
            (am.mode = 'fixed' AND COALESCE(am.fixed_value, '') <> '')
            OR (am.mode = 'dynamic' AND COALESCE(am.source_field, '') <> '')
            OR am.mode = 'manual'
          )
      )
  )`;
  const attributes = platform === 'nuvemshop'
    ? `(mp.hub_category_id IS NULL OR mp.hub_category_id NOT IN (
        SELECT cm.hub_category_id FROM channel_category_maps cm
        INNER JOIN channel_attribute_maps am ON am.channel_category_map_id = cm.id
        WHERE cm.platform = '${platform}' AND am.required = true AND NOT (
          (am.mode = 'fixed' AND COALESCE(am.fixed_value, '') <> '')
          OR (am.mode = 'dynamic' AND COALESCE(am.source_field, '') <> '') OR am.mode = 'manual'
        )
      ))`
    : legacy;
  return `(${mappedCategorySql('mp', platform)} AND ${attributes})`;
}

const EAN_REQUIRED_CATEGORY = `mp.hub_category_id IN (
  SELECT cm.hub_category_id
  FROM channel_attribute_maps am
  INNER JOIN channel_category_maps cm ON cm.id = am.channel_category_map_id
  WHERE am.required = true
    AND (am.channel_attribute_id IN ('GTIN', 'EAN', 'GTIN14') OR am.source_field = 'ean')
)`;

const DUPLICATE_EAN_DISPLAY = `(dv.ean IS NOT NULL AND dv.ean <> '' AND dv.ean IN (
  SELECT pv.ean FROM product_variants pv
  INNER JOIN product_variants other ON other.ean = pv.ean AND other.master_product_id <> pv.master_product_id
  WHERE pv.ean IS NOT NULL AND pv.ean <> ''
))`;

/**
 * Quantos dos 9 itens do checklist de catálogo estão ok. O percentual exibido é
 * `round(ok / 9 * 100)`, então ordenar por esta contagem ordena pelo percentual.
 */
export function completenessOkSql(channels: readonly CatalogChannel[]): string {
  const mapped = channels.map((channel) => mappedCategorySql('mp', channel));
  return `(
    CASE WHEN COALESCE(trim(mp.erp_sku), '') <> '' THEN 1 ELSE 0 END +
    CASE WHEN mp.id IN (SELECT master_product_id FROM product_images WHERE is_cover_eligible = true AND rights_status NOT IN ('third_party_risk', 'rejected')) THEN 1 ELSE 0 END +
    CASE WHEN ${mapped.join(' OR ') || 'false'} THEN 1 ELSE 0 END +
    CASE WHEN ${mapped.join(' AND ') || 'true'} THEN 1 ELSE 0 END +
    CASE WHEN ${channels.map(channelGreenSql).join(' AND ') || 'true'} THEN 1 ELSE 0 END +
    CASE WHEN NOT (${EAN_REQUIRED_CATEGORY}) OR dv.ean_status = 'valid' THEN 1 ELSE 0 END +
    CASE WHEN NOT (${BAD_NCM}) THEN 1 ELSE 0 END +
    CASE WHEN dv.price IS NOT NULL AND dv.price > 0 THEN 1 ELSE 0 END +
    CASE WHEN NOT (${DUPLICATE_EAN_DISPLAY}) THEN 1 ELSE 0 END
  )`;
}

const COMPLETENESS_OK_SQL = completenessOkSql(ACTIVE_CATALOG_CHANNELS);

function catalogScopeSql(baseWhere: string, filterWhere: string, filters: CatalogFilters): string {
  const linked = (channel: CatalogChannel) => `mp.id IN (
    SELECT master_product_id FROM platform_links WHERE platform = '${channel}' AND sync_status IN ('linked', 'vinculado', 'sugerido')
    UNION SELECT product_id FROM channel_listing_links WHERE channel = '${channel}' AND link_status IN ('vinculado', 'sugerido')
    UNION SELECT pv.master_product_id FROM variant_channel_prices vcp INNER JOIN product_variants pv ON pv.id = vcp.variant_id WHERE vcp.platform = '${channel}'
  )`;
  const listing = (channel: CatalogChannel) => `mp.id IN (
    SELECT master_product_id FROM platform_links WHERE platform = '${channel}' AND sync_status IN ('linked', 'vinculado', 'sugerido') AND trim(platform_product_id) <> ''
    UNION SELECT product_id FROM channel_listing_links WHERE channel = '${channel}' AND link_status IN ('vinculado', 'sugerido') AND trim(listing_id) <> ''
  )`;
  const existing = (channel: CatalogChannel) => `mp.id IN (SELECT product_id FROM channel_listing_links
    WHERE channel = '${channel}' AND link_status IN ('vinculado', 'sugerido') AND listing_id <> '')`;
  const attention = filters.link_nuvemshop?.includes('attention') || filters.link_mercadolivre?.includes('attention');
  const baseIdsSql = `SELECT mp.id FROM master_products mp WHERE ${baseWhere}`;
  const percent = (channels: readonly CatalogChannel[]) => `((${completenessOkSql(channels)} * 100 + 4) / 9)::int`;
  return `WITH catalog_base AS (
    SELECT mp.id, mp.erp_id, mp.erp_sku, mp.name, mp.brand, mp.product_format,
      mp.erp_provider, mp.erp_category_id, mp.hub_category_id, mp.ncm, mp.ncm_status,
      mp.ncm_fiscal_risk, mp.catalog_status, mp.archived_at, mp.updated_at
    FROM master_products mp WHERE ${baseWhere}
  ), catalog_display AS (
    SELECT DISTINCT ON (pv.master_product_id) pv.master_product_id, pv.price, pv.ean, pv.ean_status
    FROM product_variants pv WHERE pv.master_product_id IN (${baseIdsSql})
    ORDER BY pv.master_product_id, pv.is_default DESC, (COALESCE(pv.price, 0) > 0) DESC, pv.updated_at DESC NULLS LAST, pv.erp_sku ASC
  ), catalog_cre AS (
    SELECT pv.master_product_id,
      CASE WHEN count(pv.id) = count(s.variant_id) THEN min(s.score_ns) ELSE NULL END AS score_ns,
      CASE WHEN count(pv.id) = count(s.variant_id) THEN min(s.score_ml) ELSE NULL END AS score_ml
    FROM product_variants pv
    LEFT JOIN channel_readiness_scores s ON s.variant_id = pv.id AND s.master_product_id = pv.master_product_id
    WHERE pv.is_active = true AND pv.master_product_id IN (${baseIdsSql})
    GROUP BY pv.master_product_id
  ), catalog_facts AS (
    SELECT mp.*, dv.price AS filter_price,
      ${percent(ACTIVE_CATALOG_CHANNELS)} AS filter_hub_percent,
      ${filters.link_nuvemshop?.includes('attention') ? percent(['nuvemshop']) : 'NULL::int'} AS filter_hub_ns,
      ${filters.link_mercadolivre?.includes('attention') ? percent(['mercadolivre']) : 'NULL::int'} AS filter_hub_ml,
      cr.score_ns AS filter_score_ns, cr.score_ml AS filter_score_ml,
      ${attention ? `(mp.id IN (${SELLER_PRODUCT_IDS_SQL}))` : 'false'} AS filter_has_seller,
      ${filters.link_nuvemshop?.includes('attention') ? `(${existing('nuvemshop')})` : 'false'} AS filter_existing_ns,
      ${filters.link_mercadolivre?.includes('attention') ? `(${existing('mercadolivre')})` : 'false'} AS filter_existing_ml,
      ${filters.has_image === undefined ? 'false' : '(mp.id IN (SELECT master_product_id FROM product_images))'} AS filter_has_image,
      ${filters.rejected === undefined ? 'false' : `(${FAILED_PUSH})`} AS filter_rejected,
      ${filters.link_nuvemshop?.length ? `(${linked('nuvemshop')})` : 'false'} AS filter_linked_ns,
      ${filters.link_mercadolivre?.length ? `(${linked('mercadolivre')})` : 'false'} AS filter_linked_ml,
      ${filters.has_listing_nuvemshop === undefined ? 'false' : `(${listing('nuvemshop')})`} AS filter_listing_ns,
      ${filters.has_listing_mercadolivre === undefined ? 'false' : `(${listing('mercadolivre')})`} AS filter_listing_ml
    FROM catalog_base mp
    LEFT JOIN catalog_display dv ON dv.master_product_id = mp.id
    LEFT JOIN catalog_cre cr ON cr.master_product_id = mp.id
  ), catalog_scope AS (
    SELECT mp.* FROM catalog_facts mp WHERE ${filterWhere}
  )`;
}

/** `ORDER BY` da listagem. Sem `sortBy`, mantém o padrão por última atualização. */
export function catalogOrderSql(sortBy: CatalogSortBy | null, sortOrder: CatalogSortOrder): string {
  if (!sortBy) return 'mp.updated_at DESC, mp.erp_sku ASC';
  const direction = sortOrder === 'asc' ? 'ASC' : 'DESC';
  const expression: Record<CatalogSortBy, string> = {
    name: "lower(COALESCE(mp.name, ''))",
    sku: "lower(COALESCE(mp.erp_sku, ''))",
    price: 'dv.price',
    stock: 'COALESCE(dv.catalog_stock, dv.stock)',
    type: 'mp.product_format',
    completeness: COMPLETENESS_OK_SQL,
  };
  return `${expression[sortBy]} ${direction} NULLS LAST, mp.erp_sku ASC`;
}

export function needsDisplayVariant(sortBy: CatalogSortBy | null): boolean {
  return sortBy === 'price' || sortBy === 'stock' || sortBy === 'completeness';
}

function channelBadge(
  platform: CatalogChannel,
  links: Array<{ platform: CatalogChannel; sync_status: string }>,
  rejected: boolean
): CatalogListItem['channels'][number] {
  const link = links.find((row) => row.platform === platform);
  if (!link) return { platform, state: 'absent' };
  if (rejected || link.sync_status === 'failed') return { platform, state: 'rejected' };
  if (link.sync_status === 'linked') return { platform, state: 'published' };
  return { platform, state: 'pending' };
}

const GAP_CODES = [
  'sku',
  'cover',
  'hub_category',
  'channel_category',
  'attributes',
  'ean',
  'ncm',
  'price',
  'duplicate',
] as const;

export type CatalogGapCode = (typeof GAP_CODES)[number] | 'stock';

export async function listCatalog(input: {
  tab: CatalogTab;
  sku: string;
  name: string;
  brand: string;
  page: number;
  pageSize: number;
  erpId?: string;
  gap?: string;
  collectGapSamples?: boolean;
  all?: boolean;
  sortBy?: CatalogSortBy | null;
  sortOrder?: CatalogSortOrder;
  filters?: CatalogFilters;
}): Promise<{
  items: CatalogListItem[];
  total: number;
  page: number;
  pageSize: number;
  counts: Record<CatalogTab, number>;
  gaps: {
    missingSku: number;
    missingCategory: number;
    missingCover: number;
    missingEan: number;
    missingNcm: number;
    missingPrice: number;
    missingAttributes: number;
    missingChannelCategory: number;
    missingDuplicate: number;
    missingStock: number;
    byCode: Record<string, number>;
  };
  gapSamples: Record<string, CatalogListItem[]>;
}> {
  const params: unknown[] = [];
  const bind = (value: unknown) => {
    params.push(value);
    return `$${params.length}`;
  };
  const clauses = [ACTIVE];
  if (input.erpId) clauses.push(`mp.erp_id = ${bind(input.erpId)}`);
  const sku = input.sku.trim().toLowerCase();
  const name = input.name.trim().toLowerCase();
  const brand = input.brand.trim().toLowerCase();
  if (sku) clauses.push(`lower(mp.erp_sku) LIKE ${bind(`%${sku}%`)}`);
  if (name) clauses.push(`lower(COALESCE(mp.name, '')) LIKE ${bind(`%${name}%`)}`);
  if (brand) clauses.push(`lower(COALESCE(mp.brand, '')) LIKE ${bind(`%${brand}%`)}`);
  if (input.filters?.q) {
    const value = bind(`%${input.filters.q.toLowerCase()}%`);
    clauses.push(`(lower(mp.erp_sku) LIKE ${value} OR lower(COALESCE(mp.name, '')) LIKE ${value})`);
  }
  if (input.gap && QUALITY_GAP_SQL[input.gap]) clauses.push(QUALITY_GAP_SQL[input.gap]);
  const filterClauses = catalogFilterSql(input.filters ?? {}, bind);
  const scope = catalogScopeSql(clauses.join(' AND '), filterClauses.join(' AND ') || 'true', input.filters ?? {});
  const where = tabSql(input.tab);
  const stats = await query<Record<string, number>>(
    `${scope} SELECT ${[
      ...CATALOG_TABS.map((tab) => `COALESCE(SUM(CASE WHEN ${tabSql(tab)} THEN 1 ELSE 0 END), 0)::int AS ${tab}`),
      ...Object.entries(GAP_SQL).map(([code, sql]) => `COALESCE(SUM(CASE WHEN ${NOT_ARCHIVED} AND ${sql} THEN 1 ELSE 0 END), 0)::int AS gap_${code}`),
    ].join(', ')} FROM catalog_scope mp`, params
  );
  const stat = stats.rows[0] ?? {};
  const countRecord = Object.fromEntries(CATALOG_TABS.map((tab) => [tab, stat[tab] ?? 0])) as Record<CatalogTab, number>;
  const total = countRecord[input.tab];
  const pageSize = input.all ? Math.max(total, 1) : Math.min(Math.max(input.pageSize, 1), 100);
  const page = input.all ? 1 : Math.max(input.page, 1);
  const offset = input.all ? 0 : (page - 1) * pageSize;
  const limit = input.all ? Math.max(total, 1) : pageSize;

  const sortBy = input.sortBy ?? null;
  const sortOrder = input.sortOrder ?? 'desc';
  const usesDisplayVariant = needsDisplayVariant(sortBy);
  const displayJoin = usesDisplayVariant ? DISPLAY_VARIANT_JOIN : '';
  // Só ordena as variantes quando a ordem da linha depende delas: a ordenação extra
  // custa caro na listagem grande e não muda o que a tabela mostra.
  const variantOrder = usesDisplayVariant
    ? ' ORDER BY master_product_id, is_default DESC, (COALESCE(price, 0) > 0) DESC, updated_at DESC NULLS LAST, erp_sku ASC'
    : '';
  const productRows = await query<Pick<FlagRow, 'id' | 'erp_id' | 'erp_sku' | 'name' | 'brand' | 'product_format'
    | 'ncm_status' | 'ncm_fiscal_risk' | 'hub_category_id' | 'archived_at'>>(
    `${scope} SELECT
       mp.id, mp.erp_id, mp.erp_sku, mp.name, mp.brand, mp.product_format,
       mp.ncm_status, mp.ncm_fiscal_risk, mp.hub_category_id, mp.archived_at
     FROM catalog_scope mp
     ${displayJoin}
     WHERE ${where}
     ORDER BY ${catalogOrderSql(sortBy, sortOrder)}
     LIMIT ${limit} OFFSET ${offset}`,
    params
  );

  const ids = productRows.rows.map((row) => row.id);
  const placeholders = ids.map((_, index) => `$${index + 1}`).join(', ');
  const readinessRows = ids.length
    ? await query<ChannelReadinessRow & { master_product_id: string }>(
        `SELECT pv.master_product_id, s.score_ns, s.score_ml, s.publishable_ns, s.publishable_ml,
                s.calculated_at, s.blockers, s.top_improvements
         FROM product_variants pv
         LEFT JOIN channel_readiness_scores s ON s.variant_id = pv.id AND s.master_product_id = pv.master_product_id
         WHERE pv.is_active = true AND pv.master_product_id IN (${placeholders})`, ids
      )
    : { rows: [] };
  const readinessByProduct = new Map<string, ChannelReadinessRow[]>();
  for (const row of readinessRows.rows) {
    const rows = readinessByProduct.get(row.master_product_id) ?? [];
    rows.push(row);
    readinessByProduct.set(row.master_product_id, rows);
  }
  const variantRows = ids.length
    ? await query<VariantRow>(
        `SELECT master_product_id, is_default, updated_at, erp_sku,
                price::text AS price, promotional_price::text AS promotional_price,
                catalog_stock::text AS stock, stock::text AS publishable_stock,
                ean, ean_status
         FROM product_variants
         WHERE master_product_id IN (${placeholders})${variantOrder}`,
        ids
      )
    : { rows: [] as VariantRow[] };
  const variantByProduct = pickDisplayVariants(variantRows.rows);
  const pageRows = {
    rows: productRows.rows.map((row) => {
      const variant = variantByProduct.get(row.id);
      return {
        ...row,
        price: variant?.price ?? null,
        promotional_price: variant?.promotional_price ?? null,
        stock: variant?.stock ?? null,
        publishable_stock: variant?.publishable_stock ?? null,
        ean: variant?.ean ?? null,
        ean_status: variant?.ean_status ?? null,
      };
    }),
  };
  const empty = { rows: [] as never[] };
  const [
    covers,
    published,
    rejected,
    eanRows,
    requiredEan,
    maps,
    platformLinks,
    listingLinks,
    storeLinks,
    listings,
    categoryNames,
    sends,
  ] = await Promise.all([
    ids.length
      ? query<{
          master_product_id: string;
          source_url: string | null;
          url_normalized: string;
          sha256_hash: string | null;
          format: string | null;
          is_cover_eligible: boolean;
        }>(
          `SELECT master_product_id, source_url, url_normalized, sha256_hash, format, is_cover_eligible
           FROM product_images
           WHERE rights_status NOT IN ('third_party_risk', 'rejected')
             AND master_product_id IN (${placeholders})
           ORDER BY is_cover_eligible DESC, position_ns ASC NULLS LAST, position_bling ASC NULLS LAST, quality_score DESC NULLS LAST`,
          ids
        )
      : empty,
    ids.length
      ? query<{ master_product_id: string }>(
          `SELECT master_product_id FROM platform_links
           WHERE sync_status = 'linked' AND master_product_id IN (${placeholders})`,
          ids
        )
      : empty,
    ids.length
      ? query<{ master_product_id: string }>(
          `SELECT master_product_id FROM push_jobs
           WHERE status = 'failed' AND master_product_id IN (${placeholders})`,
          ids
        )
      : empty,
    ids.length
      ? query<{ ean: string; owners: number }>(
          `SELECT ean, count(DISTINCT master_product_id)::int AS owners
           FROM product_variants
           WHERE ean IS NOT NULL AND ean <> '' AND ean IN (
             SELECT ean FROM product_variants WHERE master_product_id IN (${placeholders}) AND ean IS NOT NULL AND ean <> ''
           )
           GROUP BY ean`,
          ids
        )
      : empty,
    query<{ hub_category_id: string }>(
      `SELECT cm.hub_category_id
       FROM channel_attribute_maps am
       INNER JOIN channel_category_maps cm ON cm.id = am.channel_category_map_id
       WHERE am.required = true
         AND (am.channel_attribute_id IN ('GTIN', 'EAN', 'GTIN14') OR am.source_field = 'ean')`
    ),
    query<{
        hub_category_id: string;
        platform: CatalogChannel;
        channel_attribute_id: string | null;
        channel_attribute_name: string | null;
        required: boolean | null;
        mode: 'fixed' | 'dynamic' | 'manual' | null;
        fixed_value: string | null;
        source_field: string | null;
      }>(
        `SELECT cm.hub_category_id, cm.platform,
                am.channel_attribute_id, am.channel_attribute_name, am.required, am.mode, am.fixed_value, am.source_field
         FROM channel_category_maps cm
         LEFT JOIN channel_attribute_maps am ON am.channel_category_map_id = cm.id`
      ),
    ids.length
      ? query<{ master_product_id: string; platform: CatalogChannel; sync_status: string }>(
          `SELECT master_product_id, platform, sync_status FROM platform_links
           WHERE master_product_id IN (${placeholders})`,
          ids
        )
      : empty,
    ids.length
      ? query<{ master_product_id: string; platform: CatalogChannel; sync_status: string }>(
          `SELECT product_id AS master_product_id, channel AS platform, link_status AS sync_status
           FROM channel_listing_links
           WHERE link_status IN ('vinculado', 'sugerido') AND product_id IN (${placeholders})`,
          ids
        )
      : empty,
    ids.length
      ? query<{ master_product_id: string; platform: CatalogChannel }>(
          `SELECT DISTINCT pv.master_product_id, vcp.platform
           FROM variant_channel_prices vcp
           INNER JOIN product_variants pv ON pv.id = vcp.variant_id
           WHERE pv.master_product_id IN (${placeholders})`,
          ids
        )
      : empty,
    ids.length
      ? query<{ product_id: string; channel: CatalogChannel; listing_id: string }>(
          `SELECT product_id, channel, listing_id
           FROM channel_listing_links
           WHERE link_status IN ('vinculado', 'sugerido') AND listing_id <> '' AND product_id IN (${placeholders})`,
          ids
        )
      : empty,
    query<{ id: string; name: string }>(`SELECT id, name FROM hub_categories`),
    ids.length
      ? query<{ master_product_id: string; platform: CatalogChannel }>(
          `SELECT master_product_id, platform FROM push_jobs
           WHERE status IN ('pending', 'locked', 'blocked') AND master_product_id IN (${placeholders})
           UNION
           SELECT product_id AS master_product_id, channel AS platform FROM publish_queue
           WHERE status IN ('pending', 'processing') AND product_id IN (${ids.map((_, index) => `$${index + ids.length + 1}`).join(', ')})`,
          [...ids, ...ids]
        )
      : empty,

  ]);

  const mediaDir = getMediaStorageDir();
  const publicBase = getPublicBaseUrl();
  const coverByProduct = new Map<string, string>();
  const eligibleCoverIds = new Set<string>();
  for (const row of covers.rows) {
    if (row.is_cover_eligible) {
      eligibleCoverIds.add(row.master_product_id);
    }
    if (!coverByProduct.has(row.master_product_id)) {
      let resolvedUrl = row.source_url?.trim() || row.url_normalized;
      if (row.sha256_hash && /^[0-9a-f]{64}$/.test(row.sha256_hash)) {
        const ext = extFromImageFormat(row.format);
        const cachedFile = path.join(mediaDir, `${row.sha256_hash}.${ext}`);
        if (fs.existsSync(cachedFile)) {
          const base = publicBase || `http://localhost:${process.env.PORT ?? 3001}`;
          resolvedUrl = `${base}/api/media/${row.sha256_hash}.${ext}`;
        }
      }
      coverByProduct.set(row.master_product_id, resolvedUrl);
    }
  }
  const publishedIds = new Set(published.rows.map((row) => row.master_product_id));
  const rejectedIds = new Set(rejected.rows.map((row) => row.master_product_id));
  const duplicateEans = new Set(eanRows.rows.filter((row) => row.owners > 1).map((row) => row.ean));
  const requiredEanCategories = new Set(requiredEan.rows.map((row) => row.hub_category_id));
  const grouped = new Map<string, Map<CatalogChannel, AttributeMapInput[]>>();
  for (const row of maps.rows) {
    const platforms = grouped.get(row.hub_category_id) ?? new Map();
    const list = platforms.get(row.platform) ?? [];
    if (row.channel_attribute_id && row.mode && row.channel_attribute_name && row.required !== null) {
      list.push({
        channelAttributeId: row.channel_attribute_id,
        channelAttributeName: row.channel_attribute_name,
        required: row.required,
        mode: row.mode,
        fixedValue: row.fixed_value,
        sourceField: row.source_field,
        valueMaps: [],
      });
    } else if (!platforms.has(row.platform)) {
      platforms.set(row.platform, list);
    }
    platforms.set(row.platform, list);
    grouped.set(row.hub_category_id, platforms);
  }

  const linksByProduct = new Map<string, Array<{ platform: CatalogChannel; sync_status: string }>>();
  for (const link of platformLinks.rows) {
    rememberLink(linksByProduct, link.master_product_id, link.platform, link.sync_status);
  }
  for (const link of listingLinks.rows) {
    rememberLink(linksByProduct, link.master_product_id, link.platform, link.sync_status);
  }
  for (const link of storeLinks.rows) {
    rememberLink(linksByProduct, link.master_product_id, link.platform, 'linked');
  }
  const listingByKey = new Map(listings.rows.map((row) => [`${row.product_id}:${row.channel}`, row.listing_id]));

  const sellerProducts = await productsWithSellerWarehouse(ids);
  const categories = await resolveProductCategories(ids, ACTIVE_CATALOG_CHANNELS);
  const categoryNameById = new Map(categoryNames.rows.map((row) => [row.id, row.name]));
  const sendKeys = new Set(sends.rows.map((row) => `${row.master_product_id}:${row.platform}`));
  const activeChannels = MERCADO_LIVRE_ACTIVE
    ? (['mercadolivre', 'nuvemshop'] as const)
    : (['nuvemshop'] as const);

  const items = pageRows.rows.map((row) => {
    const platforms = row.hub_category_id ? grouped.get(row.hub_category_id) : undefined;
    const mapped = ACTIVE_CATALOG_CHANNELS.filter((channel) => categories.get(row.id)?.has(channel));
    const green = mapped.filter((channel) => {
      const inputs = platforms?.get(channel) ?? [];
      return (channel === 'nuvemshop' || inputs.length > 0) && isChannelMappingGreen(inputs);
    });
    const price = num(row.price);
    const hasCover = eligibleCoverIds.has(row.id);
    const isPublished = publishedIds.has(row.id);
    const isRejected = rejectedIds.has(row.id);
    const checklist = evaluateCatalogChecklist({
      erpId: row.erp_id,
      sku: row.erp_sku,
      hasCoverImage: hasCover,
      hubCategoryId: row.hub_category_id,
      erpCategoryMapped: mapped.length > 0,
      mappedPlatforms: mapped,
      greenPlatforms: green,
      eanStatus: row.ean_status,
      eanRequired: Boolean(row.hub_category_id && requiredEanCategories.has(row.hub_category_id)),
      ncmStatus: row.ncm_status,
      ncmFiscalRisk: row.ncm_fiscal_risk,
      price,
      hasDuplicateCandidate: Boolean(row.ean && duplicateEans.has(row.ean)),
      channels: [...ACTIVE_CATALOG_CHANNELS],
    });
    const productLinks = linksByProduct.get(row.id) ?? [];
    const scoreRows = readinessByProduct.get(row.id) ?? [];
    const readiness = {
      nuvemshop: describeChannelReadiness(scoreRows, 'nuvemshop'),
      mercadolivre: describeChannelReadiness(scoreRows, 'mercadolivre'),
    };
    const promo = num(row.promotional_price);
    const integrations = activeChannels.map((platform) => {
      const channelChecklist = evaluateCatalogChecklist({
        erpId: row.erp_id,
        sku: row.erp_sku,
        hasCoverImage: hasCover,
        hubCategoryId: row.hub_category_id,
        erpCategoryMapped: mapped.includes(platform),
        mappedPlatforms: mapped,
        greenPlatforms: green,
        eanStatus: row.ean_status,
        eanRequired: Boolean(row.hub_category_id && requiredEanCategories.has(row.hub_category_id)),
        ncmStatus: row.ncm_status,
        ncmFiscalRisk: row.ncm_fiscal_risk,
        price,
        hasDuplicateCandidate: Boolean(row.ean && duplicateEans.has(row.ean)),
        hasSellerWarehouse: sellerProducts.has(row.id),
        existingListingId: listingByKey.get(`${row.id}:${platform}`) ?? null,
        channels: [platform],
      });
      const link = productLinks.find((item) => item.platform === platform);
      return describeChannelIntegration({
        platform,
        linkStatus: link?.sync_status ?? null,
        sendRequested: sendKeys.has(`${row.id}:${platform}`),
        checklist: channelChecklist,
        readinessScore: readiness[platform].score,
      });
    });
    return {
      id: row.id,
      erpId: row.erp_id,
      sku: row.erp_sku,
      name: row.name,
      brand: row.brand,
      typeLabel: TYPE_LABEL[row.product_format] ?? 'Simples',
      formato: row.product_format,
      stock: whole(row.stock ?? row.publishable_stock),
      publishableStock: whole(row.publishable_stock),
      price,
      promotionalPrice: promo !== null && promo > 0 ? promo : null,
      coverUrl: coverByProduct.get(row.id) ?? null,
      channels: activeChannels.map((platform) => channelBadge(platform, productLinks, isRejected)),
      integrations,
      readiness,
      checklist,
      archived: row.archived_at !== null,
      published: isPublished,
      rejected: isRejected,
      categoryName: row.hub_category_id ? categoryNameById.get(row.hub_category_id) ?? null : null,
    };
  });

  const byCode = Object.fromEntries(Object.keys(GAP_SQL).map((code) => [code, stat[`gap_${code}`] ?? 0]));
  const gapSamples: Record<string, CatalogListItem[]> = {};
  if (input.collectGapSamples) {
    for (const code of Object.keys(GAP_SQL)) {
      const samplePage = await listCatalog({
        tab: 'todos',
        sku: '',
        name: '',
        brand: '',
        page: 1,
        pageSize: 40,
        gap: code,
      });
      if (samplePage.items.length > 0) gapSamples[code] = samplePage.items;
    }
  }
  return {
    items,
    total,
    page,
    pageSize: limit,
    counts: countRecord,
    gaps: {
      missingSku: byCode.sku ?? 0,
      missingCategory: byCode.hub_category ?? 0,
      missingCover: byCode.cover ?? 0,
      missingEan: byCode.ean ?? 0,
      missingNcm: byCode.ncm ?? 0,
      missingPrice: byCode.price ?? 0,
      missingAttributes: byCode.attributes ?? 0,
      missingChannelCategory: byCode.channel_category ?? 0,
      missingDuplicate: byCode.duplicate ?? 0,
      missingStock: byCode.stock ?? 0,
      byCode,
    },
    gapSamples,
  };
}

export async function loadMappedAttributePayload(
  client: Pick<PoolClient, 'query'>,
  masterProductId: string,
  variantId: string,
  platform: CatalogChannel
): Promise<Array<{ id: string; value_name: string }>> {
  const productRes = await client.query(
    `SELECT brand, name, hub_category_id FROM master_products WHERE id = $1`,
    [masterProductId]
  );
  const product = productRes.rows[0] as
    | { brand: string | null; name: string | null; hub_category_id: string | null }
    | undefined;
  if (!product?.hub_category_id) return [];

  const mapsRes = await client.query(
    `SELECT am.channel_attribute_id, am.channel_attribute_name, am.required, am.mode, am.fixed_value, am.source_field, am.id
     FROM channel_attribute_maps am
     INNER JOIN channel_category_maps cm ON cm.id = am.channel_category_map_id
     WHERE cm.hub_category_id = $1 AND cm.platform = $2`,
    [product.hub_category_id, platform]
  );
  const mapRows = mapsRes.rows as Array<{
    id: string;
    channel_attribute_id: string;
    channel_attribute_name: string;
    required: boolean;
    mode: 'fixed' | 'dynamic' | 'manual';
    fixed_value: string | null;
    source_field: string | null;
  }>;
  if (mapRows.length === 0) return [];

  const valueRes = await client.query(
    `SELECT v.channel_attribute_map_id, v.hub_value, v.channel_value
     FROM channel_attribute_value_maps v
     INNER JOIN channel_attribute_maps am ON am.id = v.channel_attribute_map_id
     INNER JOIN channel_category_maps cm ON cm.id = am.channel_category_map_id
     WHERE cm.hub_category_id = $1 AND cm.platform = $2`,
    [product.hub_category_id, platform]
  );
  const values = valueRes.rows as Array<{
    channel_attribute_map_id: string;
    hub_value: string;
    channel_value: string;
  }>;

  const attrRes = await client.query(
    `SELECT ax.canonical_name, va.canonical_value
     FROM variant_attributes va
     INNER JOIN attribute_axes ax ON ax.id = va.axis_id
     WHERE va.variant_id = $1`,
    [variantId]
  );
  const variantAttributes: Record<string, string> = {};
  for (const row of attrRes.rows as Array<{ canonical_name: string; canonical_value: string }>) {
    variantAttributes[row.canonical_name] = row.canonical_value;
  }

  const mapsInput: AttributeMapInput[] = mapRows.map((row) => ({
    channelAttributeId: row.channel_attribute_id,
    channelAttributeName: row.channel_attribute_name,
    required: row.required,
    mode: row.mode,
    fixedValue: row.fixed_value,
    sourceField: row.source_field,
    valueMaps: values
      .filter((value) => value.channel_attribute_map_id === row.id)
      .map((value) => ({ hubValue: value.hub_value, channelValue: value.channel_value })),
  }));
  if (!isChannelMappingGreen(mapsInput)) return [];
  const materialized = materializeChannelAttributes({
    maps: mapsInput,
    product: { brand: product.brand, name: product.name },
    variantAttributes,
  });
  return materialized.complete ? materialized.attributes : [];
}
