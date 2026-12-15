import { isBlankSku } from '../catalog/blank-sku.js';
import { getMarketplaceConnector } from '../connectors/strategy/factory.js';
import { ListingSearchInput, RemoteListing } from '../connectors/strategy/types.js';
import { env } from '../config/env.js';
import { query } from '../db/pool.js';
import { logger } from '../lib/logger.js';
import { exclusiveWork } from '../lib/shared-work.js';
import { connectedActiveChannels, reconcileAll } from './reconciliation.service.js';

const CHANNELS = ['mercadolivre', 'nuvemshop'] as const;
const READY_LIMIT = 40;
const SIX_HOURS_MS = 6 * 60 * 60 * 1000;

export type DuplicateConflictType = 'erp_sku' | 'erp_ean' | 'marketplace';

export interface DuplicateSearch {
  (channel: string, input: ListingSearchInput): Promise<RemoteListing[]>;
}

const CHANNEL_LABEL: Record<string, string> = {
  mercadolivre: 'Mercado Livre',
  nuvemshop: 'Nuvemshop',
  shopee: 'Shopee',
  amazon: 'Amazon',
  tiktok: 'TikTok Shop',
};

export function duplicateConflictLabel(input: {
  conflictType: DuplicateConflictType;
  marketplace: string | null;
  externalId: string;
}): string {
  if (input.conflictType === 'marketplace') {
    const channel = CHANNEL_LABEL[input.marketplace ?? ''] ?? input.marketplace ?? 'canal';
    return `Já existe no ${channel} - ${input.externalId}`;
  }
  if (input.conflictType === 'erp_ean') return `EAN repetido no ERP - ${input.externalId}`;
  return `SKU repetido no ERP - ${input.externalId}`;
}

function isActiveListing(listing: RemoteListing): boolean {
  const status = listing.status.toLowerCase();
  return status === 'ativo' || status === 'active';
}

async function openAlertExists(
  productId: string,
  conflictType: DuplicateConflictType,
  marketplace: string | null,
  externalId: string
): Promise<boolean> {
  const found = await query<{ id: string }>(
    `SELECT id FROM duplicate_alerts
     WHERE product_id = $1 AND conflict_type = $2
       AND COALESCE(marketplace, '') = COALESCE($3, '')
       AND external_id = $4 AND status = 'open'
     LIMIT 1`,
    [productId, conflictType, marketplace, externalId]
  );
  return Boolean(found.rows[0]);
}

function alertKey(productId: string, conflictType: string, marketplace: string | null, externalId: string): string {
  return `${productId}|${conflictType}|${marketplace ?? ''}|${externalId}`;
}

interface ClosedVerdict {
  verdict: string;
  justification: string | null;
  resolvedAt: Date;
}

/**
 * Memória de vereditos do scan: pares fechados com `ai_verdict` (decisão já
 * tomada pela IA/operador) dentro de DEDUP_VERDICT_TTL_DAYS. Sem `force`, o
 * detector não recria alerta para esses pares — antes ele só checava alerta
 * 'open' e reabria a cada 6h tudo o que o operador já tinha dispensado.
 */
interface ScanContext {
  force: boolean;
  closed: Map<string, ClosedVerdict>;
  suppressed: number;
}

async function loadClosedVerdicts(): Promise<Map<string, ClosedVerdict>> {
  const cutoff = new Date(Date.now() - env.DEDUP_VERDICT_TTL_DAYS * 24 * 60 * 60 * 1000);
  const rows = await query<{
    product_id: string; conflict_type: string; marketplace: string | null; external_id: string;
    ai_verdict: string; ai_justification: string | null; resolved_at: Date | string;
  }>(
    `SELECT product_id::text AS product_id, conflict_type, marketplace, external_id,
            ai_verdict, ai_justification, resolved_at
     FROM duplicate_alerts
     WHERE status IN ('resolved', 'merged', 'dismissed')
       AND ai_verdict IS NOT NULL
       AND resolved_at IS NOT NULL AND resolved_at >= $1`,
    [cutoff.toISOString()]
  );
  const closed = new Map<string, ClosedVerdict>();
  for (const row of rows.rows) {
    const key = alertKey(row.product_id, row.conflict_type, row.marketplace, row.external_id);
    const resolvedAt = new Date(row.resolved_at);
    const previous = closed.get(key);
    if (!previous || resolvedAt > previous.resolvedAt) {
      closed.set(key, { verdict: row.ai_verdict, justification: row.ai_justification, resolvedAt });
    }
  }
  return closed;
}

/**
 * Reaberturas que o bug antigo já criou: alerta 'open' SEM veredito, criado
 * depois de um alerta fechado COM veredito do mesmo par dentro do TTL. Volta a
 * ficar fechado com o veredito e a data do fechamento original. Alerta aberto
 * sem par fechado (pendência real) não é tocado.
 */
async function closeVerdictReopenings(context: ScanContext): Promise<number> {
  if (context.force || context.closed.size === 0) return 0;
  const open = await query<{ id: string; product_id: string; conflict_type: string; marketplace: string | null; external_id: string; created_at: Date | string }>(
    `SELECT id::text AS id, product_id::text AS product_id, conflict_type, marketplace, external_id, created_at
     FROM duplicate_alerts
     WHERE status = 'open' AND ai_verdict IS NULL`
  );
  let closedCount = 0;
  for (const alert of open.rows) {
    const verdict = context.closed.get(alertKey(alert.product_id, alert.conflict_type, alert.marketplace, alert.external_id));
    if (!verdict || new Date(alert.created_at) <= verdict.resolvedAt) continue;
    await query(
      `UPDATE duplicate_alerts
       SET status = 'resolved', resolved_at = $2, ai_verdict = $3, ai_justification = $4
       WHERE id::text = $1 AND status = 'open'`,
      [alert.id, verdict.resolvedAt.toISOString(), verdict.verdict, verdict.justification]
    );
    closedCount += 1;
  }
  return closedCount;
}

async function saveAlert(
  context: ScanContext,
  productId: string,
  conflictType: DuplicateConflictType,
  marketplace: string | null,
  externalId: string
): Promise<boolean> {
  if (await openAlertExists(productId, conflictType, marketplace, externalId)) return false;
  if (!context.force && context.closed.has(alertKey(productId, conflictType, marketplace, externalId))) {
    context.suppressed += 1;
    return false;
  }
  await query(
    `INSERT INTO duplicate_alerts (product_id, conflict_type, marketplace, external_id, status)
     VALUES ($1, $2, $3, $4, 'open')`,
    [productId, conflictType, marketplace, externalId]
  );
  return true;
}

async function detectErpDuplicates(context: ScanContext): Promise<number> {
  const products = await query<{ id: string; erp_id: string; erp_sku: string | null }>(
    `SELECT id, erp_id, erp_sku
     FROM master_products
     WHERE catalog_status = 'active' AND archived_at IS NULL`
  );
  const eans = await query<{ master_product_id: string; ean: string }>(
    `SELECT pv.master_product_id, pv.ean
     FROM product_variants pv
     INNER JOIN master_products mp ON mp.id = pv.master_product_id
     WHERE mp.catalog_status = 'active' AND mp.archived_at IS NULL
       AND pv.ean IS NOT NULL AND trim(pv.ean) <> ''`
  );
  const bySku = new Map<string, Array<{ id: string; erpId: string }>>();
  for (const row of products.rows) {
    if (isBlankSku(row.erp_sku)) continue;
    const key = row.erp_sku!.trim().toLowerCase();
    const list = bySku.get(key) ?? [];
    list.push({ id: row.id, erpId: row.erp_id });
    bySku.set(key, list);
  }
  const byEan = new Map<string, string[]>();
  for (const row of eans.rows) {
    const key = row.ean.trim();
    const list = byEan.get(key) ?? [];
    if (!list.includes(row.master_product_id)) list.push(row.master_product_id);
    byEan.set(key, list);
  }
  const erpIdByProduct = new Map(products.rows.map((row) => [row.id, row.erp_id]));
  let created = 0;
  for (const group of bySku.values()) {
    if (group.length < 2) continue;
    for (const product of group) {
      const other = group.find((item) => item.id !== product.id);
      if (!other) continue;
      if (await saveAlert(context, product.id, 'erp_sku', null, other.erpId)) created += 1;
    }
  }
  const skuCollisions = new Set<string>();
  const eanCollisions = new Set<string>();
  for (const group of bySku.values()) {
    if (group.length < 2) continue;
    for (const product of group) skuCollisions.add(product.id);
  }
  for (const group of byEan.values()) {
    if (group.length < 2) continue;
    for (const productId of group) eanCollisions.add(productId);
  }
  for (const group of byEan.values()) {
    if (group.length < 2) continue;
    for (const productId of group) {
      const otherId = group.find((id) => id !== productId);
      const externalId = otherId ? erpIdByProduct.get(otherId) : null;
      if (!externalId) continue;
      if (await saveAlert(context, productId, 'erp_ean', null, externalId)) created += 1;
    }
  }
  const openErp = await query<{ id: string; product_id: string; conflict_type: DuplicateConflictType }>(
    `SELECT id, product_id, conflict_type FROM duplicate_alerts
     WHERE status = 'open' AND conflict_type IN ('erp_sku', 'erp_ean')`
  );
  for (const alert of openErp.rows) {
    const stillThere = alert.conflict_type === 'erp_sku'
      ? skuCollisions.has(alert.product_id)
      : eanCollisions.has(alert.product_id);
    if (stillThere) continue;
    await query(
      `UPDATE duplicate_alerts SET status = 'resolved', resolved_at = now() WHERE id = $1`,
      [alert.id]
    );
  }
  return created;
}

async function detectMarketplaceDuplicates(search: DuplicateSearch, context: ScanContext): Promise<number> {
  const activeChannels = search === searchWithFactory ? await connectedActiveChannels() : CHANNELS;
  if (activeChannels.length === 0) return 0;
  const ready = await query<{ id: string; erp_sku: string; ean: string | null }>(
    `SELECT DISTINCT mp.id, mp.erp_sku, pv.ean
     FROM master_products mp
     INNER JOIN product_variants pv ON pv.master_product_id = mp.id AND pv.is_default = true
     INNER JOIN product_images pi ON pi.master_product_id = mp.id AND pi.is_cover_eligible = true
     WHERE mp.catalog_status = 'active' AND mp.archived_at IS NULL
       AND trim(mp.erp_sku) <> ''
       AND pv.price > 0
       AND mp.ncm_status = 'valid'
       AND mp.ncm_fiscal_risk = false
     LIMIT $1`,
    [READY_LIMIT]
  );
  let created = 0;
  for (const product of ready.rows) {
    for (const channel of activeChannels) {
      let listings: RemoteListing[] = [];
      try {
        listings = await search(channel, { sku: product.erp_sku, ean: product.ean });
      } catch {
        continue;
      }
      for (const listing of listings.filter(isActiveListing)) {
        const linked = await query(
          `SELECT 1 FROM channel_listing_links
           WHERE product_id = $1 AND channel = $2 AND listing_id = $3
           LIMIT 1`,
          [product.id, channel, listing.id]
        );
        if (linked.rows[0]) continue;
        if (await saveAlert(context, product.id, 'marketplace', channel, listing.id)) created += 1;
      }
    }
  }
  return created;
}

async function searchWithFactory(channel: string, input: ListingSearchInput): Promise<RemoteListing[]> {
  return getMarketplaceConnector(channel).searchListings(input);
}

export interface DuplicateScanResult {
  erp: number;
  marketplace: number;
  /** Pares não recriados: já fechados com veredito dentro do TTL. */
  suppressed: number;
  /** Reaberturas antigas (sem veredito) devolvidas ao veredito fechado. */
  reopeningsClosed: number;
}

/**
 * Varre o catálogo do HUB e os anúncios ativos dos canais. Não importa o conector do ERP.
 * `force` ignora a memória de vereditos (DEDUP_VERDICT_TTL_DAYS) e reprocessa tudo.
 * Devolve null quando outro scan já está rodando.
 */
export async function runDuplicateScan(
  options: { force?: boolean; search?: DuplicateSearch } = {}
): Promise<DuplicateScanResult | null> {
  const search = options.search ?? searchWithFactory;
  return await exclusiveWork('detect:duplicates', async () => {
    const context: ScanContext = { force: options.force === true, closed: new Map(), suppressed: 0 };
    if (!context.force) context.closed = await loadClosedVerdicts();
    const reopeningsClosed = await closeVerdictReopenings(context);
    const erp = await detectErpDuplicates(context);
    const marketplace = await detectMarketplaceDuplicates(search, context);
    if (context.suppressed > 0 || reopeningsClosed > 0) {
      logger.info('Detector de duplicidade: pares com veredito não reabertos', {
        suppressed: context.suppressed,
        reopeningsClosed,
        ttlDays: env.DEDUP_VERDICT_TTL_DAYS,
      });
    }
    return { erp, marketplace, suppressed: context.suppressed, reopeningsClosed };
  });
}

export async function detectDuplicates(
  search: DuplicateSearch = searchWithFactory,
  options: { force?: boolean } = {}
): Promise<DuplicateScanResult> {
  return (await runDuplicateScan({ ...options, search })) ?? { erp: 0, marketplace: 0, suppressed: 0, reopeningsClosed: 0 };
}

let scheduledRunning = false;

export function startDuplicateDetector(): void {
  const run = async () => {
    if (scheduledRunning) return;
    scheduledRunning = true;
    try {
      await detectDuplicates().catch((error: unknown) => {
        logger.error('Detector de duplicidade falhou', {
          error: error instanceof Error ? error.message : String(error),
        });
      });
      await reconcileAll().catch((error: unknown) => {
        logger.error('Reconciliação do canal falhou', {
          error: error instanceof Error ? error.message : String(error),
        });
      });
    } finally {
      scheduledRunning = false;
    }
  };
  setTimeout(() => void run(), 60_000);
  setInterval(() => void run(), SIX_HOURS_MS);
}
