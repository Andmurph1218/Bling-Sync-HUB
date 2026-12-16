import { Router, Request, Response, NextFunction } from 'express';
import express from 'express';
import { z } from 'zod';
import { requireAuth, requirePermission, requireRole } from '../auth/middleware.js';
import { query, withTransaction } from '../db/pool.js';
import { lookupChannelAttributeSpecs } from '../catalog/channel-attributes.js';
import { listCatalog, parseCatalogSort, CatalogTab } from '../catalog/list.js';
import { catalogFiltersSchema } from '../catalog/filters.js';
import { listProblems } from '../catalog/problems.js';
import {
  buildProblemsCsv,
  dismissProblems,
  expandSelection,
  listGroupItems,
  listProblemGroups,
  readProblemLog,
} from '../catalog/problem-panel.js';
import { buildQualityCsv, isQualityMetricCode, loadQualitySummary } from '../catalog/quality.js';
import { findChannelCategory } from '../catalog/channel-category-catalog.js';
import {
  descendantHubCategoryIds,
  ensureHubCategoryPath,
  linkChannelCategory,
  listFieldValues,
  loadMappingStudio,
  MappingPlatform,
  readAttributeDraft,
  replaceAttributeMaps,
  suggestStudioMappings,
} from '../catalog/mapping-studio.js';
import { buildPublishPreview, recalculateCompleteness, PublishChannel } from '../catalog/publish-preview.js';
import { calculateProductReadinessCre } from '../engines/cre.js';
import { loadCategoryCoverage } from '../services/category-resolver.service.js';
import { ErpProductUnavailableError, findProductForRefresh, ProductNotInErpError, refreshProductFromErp } from '../catalog/product-refresh.js';
import { enqueueReadyProducts, isLivePublishingEnabled } from '../queues/publish-queue.js';
import { loadConnectors } from '../connectors/load.js';
import { buildCatalogWorkbook, buildImportTemplateCsv } from '../catalog/spreadsheet.js';
import { acceptCatalogImport, buildImportErrorCsv } from '../catalog/import-jobs.js';
import { createBatchJob, readBatchJob } from '../catalog/batch-jobs.js';
import { activeErpConnector, INTEGRATION_APPS, resolveInstallStatus } from '../connectors/strategy/factory.js';
import { MERCADO_LIVRE_ACTIVE } from '../config/channels.js';
import { STOCK_LAUNCH_WARNING } from '../connectors/strategy/types.js';
import { getFullSyncStatus } from '../catalog/full-sync.js';
import { ErpPostTimeoutError, ErpRejectedError, SkuAlreadyInErpError } from '../connectors/strategy/types.js';

export const catalogRouter = Router();

const TABS = ['todos', 'publicados', 'completude', 'rejeitados', 'arquivados', 'ready', 'pendentes'] as const;

function parseTab(value: unknown): CatalogTab {
  if (value === 'prontos') return 'ready';
  return TABS.includes(value as CatalogTab) ? (value as CatalogTab) : 'todos';
}

catalogRouter.get('/api/problems', requireAuth, async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const payload = await listProblems();
    res.status(200).json(payload);
  } catch (error) {
    next(error);
  }
});

const problemSelection = z.object({
  groupKeys: z.array(z.string().max(4000)).max(500).default([]),
  itemIds: z.array(z.string().max(200)).max(5000).default([]),
});

catalogRouter.get('/api/problems/panel', requireAuth, async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const groups = await listProblemGroups();
    const counts = { todos: 0, estoque: 0, preco: 0, anuncio: 0, cadastro: 0 };
    for (const group of groups) {
      counts.todos += group.count;
      counts[group.type] += group.count;
    }
    res.status(200).json({ groups, counts });
  } catch (error) {
    next(error);
  }
});

catalogRouter.get('/api/problems/groups/:key/items', requireAuth, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const page = Math.max(Number(req.query.page) || 1, 1);
    const pageSize = Math.min(Math.max(Number(req.query.pageSize) || 25, 1), 100);
    const result = await listGroupItems(req.params.key, page, pageSize);
    if (!result) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    res.status(200).json({ ...result, page, pageSize });
  } catch (error) {
    next(error);
  }
});

catalogRouter.get('/api/problems/items/:id/log', requireAuth, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const log = await readProblemLog(req.params.id);
    if (!log) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    res.status(200).json(log);
  } catch (error) {
    next(error);
  }
});

catalogRouter.post('/api/problems/reprocess', requireRole('operator', 'admin'), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const parsed = problemSelection.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'invalid_payload' });
      return;
    }
    const ids = await expandSelection(parsed.data.groupKeys, parsed.data.itemIds);
    if (ids.length === 0) {
      res.status(400).json({ error: 'empty_selection' });
      return;
    }
    const batchJobId = await createBatchJob(req.user?.id ?? null, 'problemas', ids, {
      allowErpSync: req.user?.roles.includes('admin') ?? false,
    });
    res.status(202).json({ batchJobId, total: ids.length });
  } catch (error) {
    next(error);
  }
});

catalogRouter.post('/api/problems/dismiss', requireRole('operator', 'admin'), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const parsed = problemSelection.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'invalid_payload' });
      return;
    }
    const dismissed = await dismissProblems(parsed.data.groupKeys, parsed.data.itemIds, req.user?.id ?? null);
    res.status(200).json({ dismissed });
  } catch (error) {
    next(error);
  }
});

catalogRouter.post('/api/problems/export.csv', requireAuth, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const parsed = problemSelection.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'invalid_payload' });
      return;
    }
    const csv = await buildProblemsCsv(parsed.data.groupKeys, parsed.data.itemIds);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="erros-integracao.csv"');
    res.status(200).send(csv);
  } catch (error) {
    next(error);
  }
});

catalogRouter.get('/api/catalog/home', requireAuth, async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const [listed, categoryCoverage] = await Promise.all([
      listCatalog({ tab: 'todos', sku: '', name: '', brand: '', page: 1, pageSize: 1 }),
      loadCategoryCoverage(),
    ]);
    const startOfDay = new Date();
    startOfDay.setHours(0, 0, 0, 0);
    const [unlinked, sentToday, failedToday, queued, problems, oauth, lastOk, lastError, linkedNs, linkedMl, lastBling, awaitingNcm, awaitingEan, fiscalConflicts, readiness, variantsTotal] = await Promise.all([
      query<{ count: number }>(`SELECT count(*)::int AS count FROM matching_queue WHERE status = 'pending'`),
      query<{ count: number }>(
        `SELECT count(*)::int AS count FROM push_jobs WHERE status = 'completed' AND created_at >= $1`,
        [startOfDay.toISOString()]
      ),
      query<{ count: number }>(
        `SELECT count(*)::int AS count FROM push_jobs WHERE status = 'failed' AND created_at >= $1`,
        [startOfDay.toISOString()]
      ),
      query<{ count: number }>(
        `SELECT count(*)::int AS count FROM push_jobs WHERE status IN ('pending', 'locked') AND created_at >= $1`,
        [startOfDay.toISOString()]
      ),
      query<{ count: number }>(`SELECT count(*)::int AS count FROM push_jobs WHERE status = 'failed'`),
      query<{ provider: string; expires_at: Date | string; has_refresh: boolean }>(
        `SELECT provider, expires_at, (refresh_token_enc IS NOT NULL) AS has_refresh FROM oauth_tokens`
      ),
      query<{ last_ok: Date | string | null }>(
        `SELECT max(created_at) AS last_ok FROM push_jobs WHERE status = 'completed'`
      ),
      query<{ last_error: Date | string | null }>(
        `SELECT max(created_at) AS last_error FROM push_jobs WHERE status = 'failed'`
      ),
      query<{ count: number }>(
        `SELECT count(DISTINCT product_id)::int AS count FROM (
           SELECT master_product_id AS product_id
           FROM platform_links
           WHERE platform = 'nuvemshop' AND sync_status = 'linked'
           UNION
           SELECT product_id
           FROM channel_listing_links
           WHERE channel = 'nuvemshop' AND link_status = 'vinculado'
         ) linked_ns`
      ),
      query<{ count: number }>(
        `SELECT count(DISTINCT product_id)::int AS count FROM (
           SELECT master_product_id AS product_id
           FROM platform_links
           WHERE platform = 'mercadolivre' AND sync_status = 'linked'
           UNION
           SELECT product_id
           FROM channel_listing_links
           WHERE channel = 'mercadolivre' AND link_status = 'vinculado'
         ) linked_ml`
      ),
      query<{ last_sync: Date | string | null }>(
        `SELECT max(last_bling_sync) AS last_sync FROM master_products`
      ),
      query<{ count: number }>(
        `SELECT count(*)::int AS count
         FROM master_products
         WHERE catalog_status = 'active' AND archived_at IS NULL
           AND ncm_fiscal_risk = false
           AND ncm_status IN ('unknown', 'invalid', 'divergent', 'pending_approval')`
      ),
      query<{ count: number }>(
        `SELECT count(DISTINCT mp.id)::int AS count
         FROM master_products mp
         INNER JOIN product_variants pv
           ON pv.master_product_id = mp.id AND pv.is_default = true AND pv.is_active = true
         WHERE mp.catalog_status = 'active' AND mp.archived_at IS NULL
           AND pv.ean_status IN ('unknown', 'invalid', 'pending_validation', 'divergent')`
      ),
      query<{ count: number }>(
        `SELECT (
           (SELECT count(*)::int FROM master_products
            WHERE catalog_status = 'active' AND archived_at IS NULL
              AND (ncm_status = 'conflict' OR ncm_fiscal_risk = true))
           +
           (SELECT count(DISTINCT master_product_id)::int FROM product_variants
            WHERE is_active = true AND ean_status = 'duplicate')
         ) AS count`
      ),
      query<{ average: number | null; ready: number }>(
        `SELECT avg(score_ns) AS average,
                sum(CASE WHEN publishable_ns THEN 1 ELSE 0 END)::int AS ready
         FROM channel_readiness_scores`
      ),
      query<{ count: number }>(
        `SELECT count(*)::int AS count
         FROM product_variants pv
         INNER JOIN master_products mp ON mp.id = pv.master_product_id
         WHERE mp.catalog_status = 'active' AND mp.archived_at IS NULL AND pv.is_active = true`
      ),
    ]);
    const sync = getFullSyncStatus();
    const publicationsToday =
      (sentToday.rows[0]?.count ?? 0) +
      (failedToday.rows[0]?.count ?? 0) +
      (queued.rows[0]?.count ?? 0);
    const active = listed.counts.todos;
    const ready = listed.counts.ready;
    const linkedNuvemshopCount = linkedNs.rows[0]?.count ?? 0;
    const linkedMercadoLivreCount = linkedMl.rows[0]?.count ?? 0;
    const tokenByProvider = new Map(
      oauth.rows.map((row) => [
        row.provider,
        {
          expiresAt: new Date(row.expires_at).toISOString(),
          hasRefresh: row.has_refresh === true || String(row.has_refresh) === 't' || String(row.has_refresh) === 'true',
        },
      ])
    );
    const nsApp = INTEGRATION_APPS.find((app) => app.id === 'nuvemshop')!;
    const mlApp = INTEGRATION_APPS.find((app) => app.id === 'mercadolivre')!;
    const nsStatus = resolveInstallStatus(nsApp, tokenByProvider.get('nuvemshop') ?? null);
    const mlStatus = resolveInstallStatus(mlApp, tokenByProvider.get('mercadolivre') ?? null);
    const activeChannels = [
      {
        id: 'nuvemshop',
        name: 'Nuvemshop',
        enabled: true,
        connected: nsStatus.status === 'installed',
        statusLabel: nsStatus.status === 'installed' ? 'Conectado' : nsStatus.label,
        linkedCount: linkedNuvemshopCount,
      },
      {
        id: 'mercadolivre',
        name: 'Mercado Livre',
        enabled: MERCADO_LIVRE_ACTIVE,
        connected: MERCADO_LIVRE_ACTIVE && mlStatus.status === 'installed',
        statusLabel: !MERCADO_LIVRE_ACTIVE
          ? 'Pausado'
          : mlStatus.status === 'installed'
            ? 'Conectado'
            : mlStatus.label,
        linkedCount: linkedMercadoLivreCount,
        pausedReason: MERCADO_LIVRE_ACTIVE
          ? null
          : 'Canal desligado no HUB até nova autorização da operação. Nada é publicado nem sincronizado; os vínculos existentes são preservados.',
      },
    ];
    res.status(200).json({
      cards: {
        products: { value: listed.counts.todos, href: '/catalogo' },
        ready: { value: listed.counts.ready, href: '/catalogo?status=ready' },
        incomplete: { value: listed.counts.completude, href: '/completude' },
        unlinked: { value: unlinked.rows[0]?.count ?? 0, href: '/vinculos' },
        syncProblems: { value: problems.rows[0]?.count ?? 0, href: '/problemas' },
        publicationsToday: {
          value: publicationsToday,
          sent: sentToday.rows[0]?.count ?? 0,
          failed: failedToday.rows[0]?.count ?? 0,
          queued: queued.rows[0]?.count ?? 0,
          href: '/publicacoes',
        },
      },
      totalVariants: variantsTotal.rows[0]?.count ?? 0,
      activeChannels,
      completenessPct: active === 0 ? 0 : Math.round((ready / active) * 100),
      gaps: listed.gaps,
      categoryCoverage,
      channels: oauth.rows,
      lastSyncOk: lastOk.rows[0]?.last_ok ?? null,
      lastSyncError: lastError.rows[0]?.last_error ?? null,
      lastBlingSync: lastBling.rows[0]?.last_sync ?? null,
      linkedNuvemshop: linkedNuvemshopCount,
      linkedMercadoLivre: linkedMercadoLivreCount,
      fiscal: {
        awaitingNcm: awaitingNcm.rows[0]?.count ?? 0,
        awaitingEan: awaitingEan.rows[0]?.count ?? 0,
        conflicts: fiscalConflicts.rows[0]?.count ?? 0,
      },
      readiness: {
        averageScore: Math.round(Number(readiness.rows[0]?.average ?? 0)),
        readyToPublish: Number(readiness.rows[0]?.ready ?? 0),
      },
      livePublishing: isLivePublishingEnabled(),
      sync: {
        status: sync.status,
        startedAt: sync.startedAt,
        finishedAt: sync.finishedAt,
        seen: sync.seen,
        upserted: sync.upserted,
      },
      counts: listed.counts,
    });
  } catch (error) {
    next(error);
  }
});

catalogRouter.get('/api/catalog/products', requireAuth, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const filters = catalogFiltersSchema.safeParse(req.query);
    if (!filters.success) {
      res.status(400).json({ error: 'invalid_filters', fields: filters.error.flatten().fieldErrors });
      return;
    }
    const page = Number(req.query.page ?? 1);
    const pageSize = Number(req.query.pageSize ?? 50);
    const { sortBy, sortOrder } = parseCatalogSort(req.query.sortBy, req.query.sortOrder);
    const listed = await listCatalog({
      tab: parseTab(req.query.status),
      sku: String(req.query.sku ?? ''),
      name: String(req.query.name ?? ''),
      brand: String(req.query.brand ?? ''),
      page: Number.isFinite(page) ? page : 1,
      pageSize: Number.isFinite(pageSize) ? pageSize : 50,
      gap: String(req.query.pendencia ?? '') || undefined,
      sortBy,
      sortOrder,
      filters: filters.data,
    });
    res.status(200).json({ ...listed, sortBy, sortOrder });
  } catch (error) {
    next(error);
  }
});

catalogRouter.get('/api/catalog/products/:erpId/variants', requireAuth, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const rows = await query<{
      id: string;
      erp_sku: string;
      price: string | null;
      stock: string | null;
      ean: string | null;
    }>(
      `SELECT pv.id, pv.erp_sku, pv.price::text AS price,
              COALESCE(pv.catalog_stock, pv.stock)::text AS stock, pv.ean
       FROM product_variants pv
       INNER JOIN master_products mp ON mp.id = pv.master_product_id
       WHERE mp.erp_id = $1 AND mp.catalog_status = 'active'
       ORDER BY pv.is_default DESC, pv.erp_sku ASC`,
      [req.params.erpId]
    );
    res.status(200).json({
      variants: rows.rows.map((row) => ({
        id: row.id,
        sku: row.erp_sku,
        price: row.price,
        stock: row.stock === null ? null : Math.floor(Number(row.stock)),
        ean: row.ean,
      })),
    });
  } catch (error) {
    next(error);
  }
});

catalogRouter.get('/api/catalog/products/:erpId/sheet', requireAuth, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const listed = await listCatalog({
      tab: 'todos',
      sku: '',
      name: '',
      brand: '',
      page: 1,
      pageSize: 1,
      erpId: req.params.erpId,
    });
    const archived = listed.items[0]
      ? { items: [] as typeof listed.items }
      : await listCatalog({
          tab: 'arquivados',
          sku: '',
          name: '',
          brand: '',
          page: 1,
          pageSize: 1,
          erpId: req.params.erpId,
        });
    const item = listed.items[0] ?? archived.items[0];
    if (!item) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    const [images, links, prices, category] = await Promise.all([
      query<{ url_normalized: string; is_cover_eligible: boolean; position_ml: number | null; position_ns: number | null; rights_status: string }>(
        `SELECT url_normalized, is_cover_eligible, position_ml, position_ns, rights_status
         FROM product_images WHERE master_product_id = $1
         ORDER BY is_cover_eligible DESC, position_ml`,
        [item.id]
      ),
      query<{ platform: string; sync_status: string; platform_product_id: string }>(
        `SELECT platform, sync_status, platform_product_id FROM platform_links WHERE master_product_id = $1`,
        [item.id]
      ),
      query<{ platform: string; store_price: string | null; store_promotional_price: string | null }>(
        `SELECT vcp.platform, vcp.store_price::text AS store_price, vcp.store_promotional_price::text AS store_promotional_price
         FROM variant_channel_prices vcp
         INNER JOIN product_variants pv ON pv.id = vcp.variant_id
         WHERE pv.master_product_id = $1 AND pv.is_default = true`,
        [item.id]
      ),
      query<{ id: string; name: string }>(
        `SELECT c.id, c.name
         FROM hub_categories c
         INNER JOIN master_products mp ON mp.hub_category_id = c.id
         WHERE mp.id = $1`,
        [item.id]
      ),
    ]);
    res.status(200).json({
      item,
      images: images.rows,
      links: links.rows,
      storePrices: prices.rows,
      category: category.rows[0] ?? null,
    });
  } catch (error) {
    next(error);
  }
});

async function setArchived(ids: string[], archived: boolean): Promise<number> {
  let count = 0;
  for (const id of ids) {
    const updated = archived
      ? await query<{ id: string }>(
          `UPDATE master_products
           SET archived_at = now(), updated_at = now()
           WHERE id = $1 AND catalog_status = 'active'
           RETURNING id`,
          [id]
        )
      : await query<{ id: string }>(
          `UPDATE master_products
           SET archived_at = NULL, updated_at = now()
           WHERE id = $1 AND catalog_status = 'active'
           RETURNING id`,
          [id]
        );
    count += updated.rows.length;
  }
  return count;
}

catalogRouter.post(
  '/api/catalog/products/:id/archive',
  requireRole('operator', 'admin'),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const count = await setArchived([req.params.id], true);
      if (count === 0) {
        res.status(404).json({ error: 'not_found' });
        return;
      }
      res.status(200).json({ archived: true, erpUntouched: true });
    } catch (error) {
      next(error);
    }
  }
);

catalogRouter.post(
  '/api/catalog/products/:id/unarchive',
  requireRole('operator', 'admin'),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const count = await setArchived([req.params.id], false);
      if (count === 0) {
        res.status(404).json({ error: 'not_found' });
        return;
      }
      res.status(200).json({ archived: false, erpUntouched: true });
    } catch (error) {
      next(error);
    }
  }
);

const bulkSchema = z.object({ ids: z.array(z.string().uuid()).min(1).max(100) });

catalogRouter.post(
  '/api/catalog/products/archive-bulk',
  requireRole('operator', 'admin'),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = bulkSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'invalid_payload' });
        return;
      }
      const count = await setArchived(parsed.data.ids, true);
      res.status(200).json({ archived: count, erpUntouched: true });
    } catch (error) {
      next(error);
    }
  }
);

const sendListSchema = z.object({
  ids: z.array(z.string().uuid()).min(1).max(100),
  channel: z.enum(['mercadolivre', 'nuvemshop']).default('mercadolivre'),
});

catalogRouter.post(
  '/api/catalog/products/send-list',
  requireRole('operator', 'admin'),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = sendListSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'invalid_payload' });
        return;
      }
      const result = await enqueueReadyProducts(parsed.data.ids, parsed.data.channel);
      res.status(202).json({ ...result, published: false });
    } catch (error) {
      next(error);
    }
  }
);

catalogRouter.post(
  '/api/catalog/products/recalculate-completeness',
  requireRole('operator', 'admin'),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = bulkSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'invalid_payload' });
        return;
      }
      const items = await recalculateCompleteness(parsed.data.ids);
      res.status(200).json({ items, published: false });
    } catch (error) {
      next(error);
    }
  }
);

/**
 * Recalcula a prontidão do produto só com o banco local: CRE grava as notas em
 * channel_readiness_scores e o checklist é lido do catálogo. Nenhuma chamada ao
 * Bling ou à Nuvemshop e nenhum job na fila — a ação é do operador, não do sync.
 */
type ReadinessRow = {
  variant_id: string;
  score_bling: number;
  score_ml: number;
  score_ns: number;
  publishable_bling: boolean;
  publishable_ml: boolean;
  publishable_ns: boolean;
  blockers: string[];
  top_improvements: unknown;
};

/** Item do catálogo + notas da variante exibida. Usado pelos dois recálculos. */
async function respondWithReadiness(
  res: Response,
  product: { id: string; erp_id: string },
  notes: string[] = []
): Promise<void> {
  const [listed, scores] = await Promise.all([
    listCatalog({
      tab: 'todos',
      sku: '',
      name: '',
      brand: '',
      page: 1,
      pageSize: 1,
      erpId: product.erp_id,
    }),
    query<ReadinessRow>(
      `SELECT s.variant_id, s.score_bling, s.score_ml, s.score_ns,
              s.publishable_bling, s.publishable_ml, s.publishable_ns,
              s.blockers, s.top_improvements
       FROM channel_readiness_scores s
       INNER JOIN product_variants pv ON pv.id = s.variant_id
       WHERE s.master_product_id = $1
       ORDER BY pv.is_default DESC, pv.erp_sku ASC`,
      [product.id]
    ),
  ]);

  const item = listed.items[0];
  if (!item) {
    res.status(404).json({ error: 'not_found' });
    return;
  }
  res.status(200).json({ item, readiness: scores.rows, notes });
}

/**
 * Recalcula a prontidão só com o banco local: CRE grava as notas em
 * channel_readiness_scores e o checklist é lido do catálogo. Nenhuma chamada ao
 * Bling ou à Nuvemshop e nenhum job na fila — a ação é do operador, não do sync.
 */
catalogRouter.post(
  '/api/catalog/products/:id/recalculate-readiness',
  requireRole('operator', 'admin'),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const product = await findProductForRefresh(req.params.id);
      if (!product) {
        res.status(404).json({ error: 'not_found' });
        return;
      }
      await calculateProductReadinessCre(product.id);
      await respondWithReadiness(res, product);
    } catch (error) {
      next(error);
    }
  }
);

/**
 * Puxa UM produto do ERP e recalcula. O custo é uma requisição para o produto
 * (mais uma por variação filha, quando o pai não traz a grade), protegida pelo
 * rate limit global do Bling. Sem Full Sync e sem job de fila de publicação.
 */
catalogRouter.post(
  '/api/catalog/products/:id/sync-and-recalculate',
  requireRole('operator', 'admin'),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const product = await findProductForRefresh(req.params.id);
      if (!product) {
        res.status(404).json({ error: 'not_found' });
        return;
      }
      let notes: string[] = [];
      try {
        notes = (await refreshProductFromErp(product.erp_id)).notes;
      } catch (error) {
        if (error instanceof ProductNotInErpError) {
          res.status(404).json({ error: 'erp_not_found', message: error.message });
          return;
        }
        if (error instanceof ErpProductUnavailableError) {
          res.status(502).json({ error: 'erp_unavailable', message: error.message });
          return;
        }
        throw error;
      }
      await respondWithReadiness(res, product, notes);
    } catch (error) {
      next(error);
    }
  }
);

catalogRouter.post(
  '/api/catalog/publish/batch',
  requirePermission('push:execute'),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = sendListSchema.safeParse(req.body ?? { ids: req.body?.ids, channel: 'mercadolivre' });
      if (!parsed.success) {
        res.status(400).json({ error: 'invalid_payload' });
        return;
      }
      const result = await enqueueReadyProducts(parsed.data.ids, parsed.data.channel);
      res.status(202).json({ ...result, published: false });
    } catch (error) {
      next(error);
    }
  }
);

catalogRouter.post(
  '/api/catalog/:id/simulate',
  requirePermission('push:simulate'),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      if (!z.string().uuid().safeParse(req.params.id).success) {
        res.status(400).json({ error: 'invalid_product_id' });
        return;
      }
      const channel = req.query.channel === 'nuvemshop' ? 'nuvemshop' : 'mercadolivre';
      const preview = await buildPublishPreview(req.params.id, channel as PublishChannel);
      if (!preview) {
        res.status(404).json({ error: 'not_found' });
        return;
      }
      res.status(200).json(preview);
    } catch (error) {
      next(error);
    }
  }
);

catalogRouter.post(
  '/api/catalog/products/:id/simulate-publish',
  requirePermission('push:simulate'),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const channel = req.query.channel === 'nuvemshop' ? 'nuvemshop' : 'mercadolivre';
      const preview = await buildPublishPreview(req.params.id, channel as PublishChannel);
      if (!preview) {
        res.status(404).json({ error: 'not_found' });
        return;
      }
      res.status(200).json(preview);
    } catch (error) {
      next(error);
    }
  }
);

catalogRouter.get('/api/ops/queues', requireRole('operator', 'admin'), async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const { collectQueueObservability } = await import('../queues/metrics.js');
    res.status(200).json(await collectQueueObservability());
  } catch (error) {
    next(error);
  }
});

catalogRouter.get('/api/ops/background', requireRole('operator', 'admin'), async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const { collectOpsBackground } = await import('../queues/ops-background.js');
    res.status(200).json(await collectOpsBackground());
  } catch (error) {
    next(error);
  }
});

/** Badge do menu: total de jobs falhos nas filas + itens falhos em lotes ativos. */
catalogRouter.get('/api/ops/failures/count', requireRole('operator', 'admin'), async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const { collectOpsBackground } = await import('../queues/ops-background.js');
    const snapshot = await collectOpsBackground();
    const queuesWithFailures = snapshot.queues.filter((queue) => queue.failed > 0).length;
    res.status(200).json({ count: snapshot.failedTotal, queues: queuesWithFailures });
  } catch (error) {
    next(error);
  }
});

catalogRouter.post('/api/ops/queues/:name/retry-failed', requireRole('operator', 'admin'), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { retryFailedJobs } = await import('../queues/ops-background.js');
    res.status(200).json(await retryFailedJobs(req.params.name));
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'unknown_queue') {
      res.status(404).json({ error: 'unknown_queue' });
      return;
    }
    next(error);
  }
});

catalogRouter.post('/api/ops/queues/:name/clean-completed', requireRole('operator', 'admin'), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { cleanCompletedJobs } = await import('../queues/ops-background.js');
    res.status(200).json(await cleanCompletedJobs(req.params.name));
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'unknown_queue') {
      res.status(404).json({ error: 'unknown_queue' });
      return;
    }
    next(error);
  }
});

catalogRouter.get('/api/dead-letters', requireRole('operator', 'admin'), async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const { listOpenDeadLetters } = await import('../queues/dead-letters.js');
    res.status(200).json({ items: await listOpenDeadLetters() });
  } catch (error) {
    next(error);
  }
});

catalogRouter.post('/api/dead-letters/:id/replay', requireRole('operator', 'admin'), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const { replayDeadLetter } = await import('../queues/dead-letters.js');
    const result = await replayDeadLetter(req.params.id);
    res.status(200).json(result);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Não foi possível reprocessar.';
    if (
      message.includes('não encontrada')
      || message.includes('já foi reprocessada')
      || message.includes('não tem')
      || message.includes('ainda não tem')
    ) {
      res.status(400).json({ error: 'dead_letter_rejected', message });
      return;
    }
    next(error);
  }
});

/** "Limpar Erros Desta Fila": dispensa as cartas abertas e limpa os jobs falhos do Redis. */
catalogRouter.post('/api/dead-letters/dismiss-queue', requireRole('operator', 'admin'), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const queue = String(req.body?.queue ?? '').trim();
    if (!queue) {
      res.status(400).json({ error: 'queue_required', message: 'Informe a fila a limpar.' });
      return;
    }
    const { dismissQueueLetters } = await import('../queues/dead-letters.js');
    res.status(200).json(await dismissQueueLetters(queue));
  } catch (error) {
    next(error);
  }
});

/** "Reprocessar Todos" de uma fila: replay das cartas abertas, uma a uma. */
catalogRouter.post('/api/dead-letters/replay-queue', requireRole('operator', 'admin'), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const queue = String(req.body?.queue ?? '').trim();
    if (!queue) {
      res.status(400).json({ error: 'queue_required', message: 'Informe a fila a reprocessar.' });
      return;
    }
    const { replayQueueLetters } = await import('../queues/dead-letters.js');
    res.status(200).json(await replayQueueLetters(queue));
  } catch (error) {
    next(error);
  }
});

catalogRouter.get(
  '/api/catalog/publish-queue',
  requireRole('operator', 'admin'),
  async (_req: Request, res: Response, next: NextFunction) => {
    try {
      const rows = await query<{
        id: string;
        channel: string;
        status: string;
        error_message: string | null;
        sku: string;
        name: string | null;
        erp_id: string;
      }>(
        `SELECT pq.id, pq.channel, pq.status, pq.error_message, mp.erp_sku AS sku, mp.name, mp.erp_id
         FROM publish_queue pq
         INNER JOIN master_products mp ON mp.id = pq.product_id
         ORDER BY pq.created_at DESC
         LIMIT 50`
      );
      res.status(200).json({ items: rows.rows, published: false });
    } catch (error) {
      next(error);
    }
  }
);

catalogRouter.get('/api/catalog/lookup', requireAuth, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const sku = String(req.query.sku ?? '').trim();
    if (!sku) {
      res.status(200).json({ found: false });
      return;
    }
    const found = await query<{ id: string; erp_id: string; name: string | null; erp_sku: string }>(
      `SELECT id, erp_id, name, erp_sku FROM master_products WHERE erp_sku = $1 AND catalog_status = 'active' LIMIT 1`,
      [sku]
    );
    const row = found.rows[0];
    res.status(200).json(row ? { found: true, product: row } : { found: false });
  } catch (error) {
    next(error);
  }
});

catalogRouter.get('/api/catalog/check-exists', requireAuth, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const term = String(req.query.term ?? '').trim();
    if (!term) {
      res.status(400).json({ error: 'term_required' });
      return;
    }
    const found = await query<{ id: string; erp_id: string; erp_sku: string; name: string | null; ean: string | null }>(
      `SELECT mp.id, mp.erp_id, mp.erp_sku, mp.name, pv.ean
       FROM master_products mp
       LEFT JOIN product_variants pv ON pv.master_product_id = mp.id AND pv.is_default = true
       WHERE mp.catalog_status = 'active'
         AND (lower(mp.erp_sku) = lower($1) OR pv.ean = $1)
       LIMIT 1`,
      [term]
    );
    const row = found.rows[0];
    res.status(200).json(
      row
        ? {
            exists: true,
            product: { id: row.id, erpId: row.erp_id, sku: row.erp_sku, name: row.name, ean: row.ean },
          }
        : { exists: false }
    );
  } catch (error) {
    next(error);
  }
});

async function saveQuickProduct(input: {
  erpId: string;
  sku: string;
  name: string;
  price: number;
  stock: number;
  imageUrl?: string;
  stockWarning: string | null;
}): Promise<{ id: string; erpId: string; sku: string; price: number; stock: number; stockWarning: string | null }> {
  return withTransaction(async (client) => {
    const created = await client.query<{ id: string; erp_id: string }>(
      `INSERT INTO master_products (erp_id, erp_sku, name, bling_tipo, product_format)
       VALUES ($1, $2, $3, 'P', 'S')
       RETURNING id, erp_id`,
      [input.erpId, input.sku, input.name]
    );
    const product = created.rows[0]!;
    await client.query(
      `INSERT INTO product_variants (master_product_id, erp_sku, is_default, product_format, price, catalog_stock)
       VALUES ($1, $2, true, 'S', $3, $4)`,
      [product.id, input.sku, input.price, input.stock]
    );
    if (input.imageUrl && /^https?:\/\//i.test(input.imageUrl)) {
      await client.query(
        `INSERT INTO product_images (
           master_product_id, source_url, url_normalized, source_platform, is_cover_eligible, rights_status
         ) VALUES ($1, $2, $2, 'bling', true, 'owned')`,
        [product.id, input.imageUrl]
      );
    }
    if (input.stockWarning) {
      await client.query(
        `INSERT INTO sync_logs (product_id, platform, direction, status, error_detail, idempotency_key)
         VALUES ($1, 'bling', 'outbound', 'failed', $2, $3)`,
        [product.id, STOCK_LAUNCH_WARNING, `bling-stock:${input.erpId}`]
      );
    }
    return {
      id: product.id,
      erpId: product.erp_id,
      sku: input.sku,
      price: input.price,
      stock: input.stock,
      stockWarning: input.stockWarning,
    };
  });
}

catalogRouter.post(
  '/api/catalog/products',
  requireRole('operator', 'admin'),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = z
        .object({
          sku: z.string().trim().min(1).max(80),
          name: z.string().trim().min(1).max(300),
          price: z.number().finite().nonnegative(),
          stock: z.number().finite().nonnegative(),
          imageUrl: z.string().trim().max(2000).optional(),
        })
        .safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'invalid_payload' });
        return;
      }
      const existing = await query<{ erp_id: string }>(
        `SELECT mp.erp_id
         FROM master_products mp
         LEFT JOIN product_variants pv ON pv.master_product_id = mp.id AND pv.is_default = true
         WHERE mp.catalog_status = 'active'
           AND (lower(mp.erp_sku) = lower($1) OR pv.ean = $1)
         LIMIT 1`,
        [parsed.data.sku]
      );
      if (existing.rows[0]) {
        res.status(409).json({
          error: 'already_exists',
          product: { erpId: existing.rows[0].erp_id },
        });
        return;
      }
      let erpId = '';
      let stockWarning: string | null = null;
      try {
        await loadConnectors();
        const createdErp = await activeErpConnector().createProduct({
          name: parsed.data.name,
          sku: parsed.data.sku,
          price: parsed.data.price,
          stock: parsed.data.stock,
        });
        erpId = createdErp.erp_id;
        stockWarning = createdErp.stockWarning;
      } catch (error) {
        if (error instanceof SkuAlreadyInErpError) {
          if (error.erpId) {
            const recovered = await saveQuickProduct({
              erpId: error.erpId,
              sku: parsed.data.sku,
              name: parsed.data.name,
              price: parsed.data.price,
              stock: parsed.data.stock,
              imageUrl: parsed.data.imageUrl,
              stockWarning: null,
            });
            res.status(201).json({ ...recovered, recovered: true });
            return;
          }
          res.status(409).json({ error: 'sku_exists_in_bling', message: error.message });
          return;
        }
        if (error instanceof ErpPostTimeoutError) {
          res.status(422).json({ error: 'bling_unconfirmed', message: error.message });
          return;
        }
        if (error instanceof ErpRejectedError) {
          res.status(422).json({ error: 'bling_rejected', message: `Erro no Bling: ${error.message}` });
          return;
        }
        throw error;
      }
      if (!erpId || erpId.startsWith('local-')) {
        res.status(422).json({ error: 'bling_rejected', message: 'Erro no Bling: o ERP não devolveu um ID oficial.' });
        return;
      }
      const product = await saveQuickProduct({
        erpId,
        sku: parsed.data.sku,
        name: parsed.data.name,
        price: parsed.data.price,
        stock: parsed.data.stock,
        imageUrl: parsed.data.imageUrl,
        stockWarning,
      });
      res.status(201).json(product);
    } catch (error) {
      next(error);
    }
  }
);

catalogRouter.get('/api/catalog/export', requireAuth, async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const file = await buildCatalogWorkbook();
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', 'attachment; filename="catalogo.xlsx"');
    res.status(200).send(file);
  } catch (error) {
    next(error);
  }
});

catalogRouter.get('/api/catalog/quality', requireAuth, async (_req: Request, res: Response, next: NextFunction) => {
  try {
    res.status(200).json(await loadQualitySummary());
  } catch (error) {
    next(error);
  }
});

catalogRouter.get('/api/catalog/quality/export.csv', requireAuth, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const gap = req.query.gap;
    if (gap !== undefined && !isQualityMetricCode(gap)) {
      res.status(400).json({ error: 'invalid_gap' });
      return;
    }
    const csv = await buildQualityCsv(gap);
    const fileName = gap ? `qualidade-${gap}.csv` : 'relatorio-qualidade.csv';
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${fileName}"`);
    res.status(200).send(csv);
  } catch (error) {
    next(error);
  }
});

catalogRouter.post(
  '/api/catalog/import',
  requireRole('operator', 'admin'),
  express.raw({ type: () => true, limit: '8mb' }),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const file = Buffer.isBuffer(req.body) ? req.body : Buffer.from([]);
      if (file.length < 4) {
        res.status(400).json({ error: 'invalid_file' });
        return;
      }
      const fileName = decodeURIComponent(String(req.headers['x-file-name'] ?? 'catalogo.xlsx'));
      const accepted = await acceptCatalogImport({ userId: req.user?.id ?? null, fileName, file });
      res.status(accepted.status).json(accepted.body);
    } catch (error) {
      next(error);
    }
  }
);

catalogRouter.get('/api/catalog/import/template.csv', requireRole('operator', 'admin'), (_req: Request, res: Response) => {
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', 'attachment; filename="template-catalogo.csv"');
  res.status(200).send(buildImportTemplateCsv());
});

catalogRouter.get('/api/catalog/imports', requireRole('admin'), async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const rows = await query(
      `SELECT j.id, j.file_name, j.status, j.total, j.rows_processed, j.rows_error, j.created_at, j.finished_at,
              COALESCE(u.name, 'HUB') AS user_name
       FROM import_jobs j
       LEFT JOIN users u ON u.id = j.user_id
       ORDER BY j.created_at DESC
       LIMIT 100`
    );
    res.status(200).json({ jobs: rows.rows });
  } catch (error) {
    next(error);
  }
});

catalogRouter.get('/api/catalog/imports/:id', requireRole('admin'), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const rows = await query(
      `SELECT j.id, j.file_name, j.status, j.total, j.rows_processed, j.rows_error, j.error_log, j.created_at,
              COALESCE(u.name, 'HUB') AS user_name
       FROM import_jobs j
       LEFT JOIN users u ON u.id = j.user_id
       WHERE j.id = $1`,
      [req.params.id]
    );
    if (!rows.rows[0]) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    res.status(200).json(rows.rows[0]);
  } catch (error) {
    next(error);
  }
});

catalogRouter.get('/api/catalog/imports/:id/errors.csv', requireRole('admin'), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const rows = await query<{ error_log: Array<{ sku?: string; message?: string; cells?: Record<string, string> }> }>(
      `SELECT error_log FROM import_jobs WHERE id = $1`,
      [req.params.id]
    );
    if (!rows.rows[0]) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="erros-importacao.csv"');
    res.status(200).send(buildImportErrorCsv(rows.rows[0].error_log ?? []));
  } catch (error) {
    next(error);
  }
});

catalogRouter.post('/api/catalog/batch-jobs', requireRole('operator', 'admin'), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const parsed = z.object({
      action: z.enum(['arquivar', 'completude', 'envio']),
      ids: z.array(z.string().uuid()).min(1).max(100),
    }).safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'invalid_payload' });
      return;
    }
    const batchJobId = await createBatchJob(req.user?.id ?? null, parsed.data.action, parsed.data.ids);
    res.status(202).json({ batchJobId });
  } catch (error) {
    next(error);
  }
});

catalogRouter.get('/api/catalog/batch-jobs/:id', requireRole('operator', 'admin'), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const job = await readBatchJob(req.params.id);
    if (!job) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    res.status(200).json(job);
  } catch (error) {
    next(error);
  }
});

catalogRouter.get('/api/catalog/batch-jobs/:id/errors.csv', requireRole('operator', 'admin'), async (req: Request, res: Response, next: NextFunction) => {
  try {
    const job = await readBatchJob(req.params.id);
    if (!job) {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    const lines = ['id,message', ...job.errors.map((row) => `${row.id},"${String(row.message).replace(/"/g, '""')}"`)];
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.status(200).send(lines.join('\n'));
  } catch (error) {
    next(error);
  }
});

catalogRouter.get('/api/catalog/categories', requireAuth, async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const rows = await query<{ id: string; parent_id: string | null; name: string }>(
      `SELECT id, parent_id, name FROM hub_categories ORDER BY name ASC`
    );
    res.status(200).json({ categories: rows.rows });
  } catch (error) {
    next(error);
  }
});

const categorySchema = z.object({
  name: z.string().min(2),
  parentId: z.string().uuid().nullable().optional(),
});

catalogRouter.post(
  '/api/catalog/categories',
  requireRole('operator', 'admin'),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = categorySchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'invalid_payload' });
        return;
      }
      const created = await query<{ id: string; name: string; parent_id: string | null }>(
        `INSERT INTO hub_categories (name, parent_id) VALUES ($1, $2) RETURNING id, name, parent_id`,
        [parsed.data.name.trim(), parsed.data.parentId ?? null]
      );
      res.status(201).json({ category: created.rows[0] });
    } catch (error) {
      next(error);
    }
  }
);

catalogRouter.put(
  '/api/catalog/products/:id/category',
  requireRole('operator', 'admin'),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = z.string().uuid().nullable().safeParse(req.body?.hubCategoryId ?? null);
      if (!parsed.success) {
        res.status(400).json({ error: 'invalid_payload' });
        return;
      }
      const hubCategoryId = parsed.data;
      const updated = await query(
        `UPDATE master_products SET hub_category_id = $2, updated_at = now()
         WHERE id = $1 AND catalog_status = 'active'`,
        [req.params.id, hubCategoryId]
      );
      if ((updated.rowCount ?? 0) === 0) {
        res.status(404).json({ error: 'not_found' });
        return;
      }
      await recalculateCompleteness([req.params.id]);
      res.status(200).json({ hubCategoryId });
    } catch (error) {
      next(error);
    }
  }
);

catalogRouter.get('/api/catalog/channel-attributes', requireAuth, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const platform = req.query.platform === 'nuvemshop' ? 'nuvemshop' : 'mercadolivre';
    const channelCategoryId = String(req.query.channelCategoryId ?? '');
    res.status(200).json(lookupChannelAttributeSpecs(platform, channelCategoryId));
  } catch (error) {
    next(error);
  }
});

catalogRouter.get('/api/catalog/categories/:id/channels', requireAuth, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const maps = await query<{
      id: string;
      platform: string;
      channel_category_id: string;
      channel_category_name: string;
      channel_attribute_id: string | null;
      channel_attribute_name: string | null;
      required: boolean | null;
      mode: string | null;
      fixed_value: string | null;
      source_field: string | null;
      attribute_map_id: string | null;
    }>(
      `SELECT cm.id, cm.platform, cm.channel_category_id, cm.channel_category_name,
              am.id AS attribute_map_id, am.channel_attribute_id, am.channel_attribute_name,
              am.required, am.mode, am.fixed_value, am.source_field
       FROM channel_category_maps cm
       LEFT JOIN channel_attribute_maps am ON am.channel_category_map_id = cm.id
       WHERE cm.hub_category_id = $1
       ORDER BY cm.platform, am.channel_attribute_id`,
      [req.params.id]
    );
    res.status(200).json({ rows: maps.rows });
  } catch (error) {
    next(error);
  }
});

catalogRouter.get('/api/catalog/mapping-studio', requireAuth, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const platform = mappingPlatform(req.query.platform) ?? 'nuvemshop';
    res.status(200).json(await loadMappingStudio(platform));
  } catch (error) {
    next(error);
  }
});

catalogRouter.get('/api/catalog/mapping-studio/suggest', requireAuth, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const platform = mappingPlatform(req.query.platform);
    if (!platform) {
      res.status(400).json({ error: 'invalid_platform' });
      return;
    }
    res.status(200).json({ suggestions: await suggestStudioMappings(platform) });
  } catch (error) {
    next(error);
  }
});

catalogRouter.get('/api/catalog/mapping-studio/values', requireAuth, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const values = await listFieldValues(String(req.query.field ?? ''));
    if (!values) {
      res.status(400).json({ error: 'unknown_field' });
      return;
    }
    res.status(200).json({ values });
  } catch (error) {
    next(error);
  }
});

catalogRouter.get('/api/catalog/mapping-studio/attributes', requireAuth, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const platform = mappingPlatform(req.query.platform);
    const hubCategoryId = String(req.query.hubCategoryId ?? '');
    if (!platform || !z.string().uuid().safeParse(hubCategoryId).success) {
      res.status(400).json({ error: 'invalid_payload' });
      return;
    }
    const draft = await readAttributeDraft(hubCategoryId, platform);
    if (!draft) {
      res.status(404).json({ error: 'not_mapped' });
      return;
    }
    res.status(200).json(draft);
  } catch (error) {
    next(error);
  }
});

const categoryLinkSchema = z.object({
  platform: z.enum(['nuvemshop', 'mercadolivre']),
  items: z.array(z.object({
    hubCategoryId: z.string().uuid().nullable(),
    path: z.array(z.string().trim().min(1).max(120)).min(1).max(8),
    channelCategoryId: z.string().min(1),
    channelCategoryName: z.string().min(1),
  })).min(1).max(300),
});

catalogRouter.post(
  '/api/catalog/mapping-studio/categories',
  requireRole('operator', 'admin'),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = categoryLinkSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'invalid_payload' });
        return;
      }
      if (parsed.data.items.some((item) => !findChannelCategory(parsed.data.platform, item.channelCategoryId))) {
        res.status(400).json({ error: 'unknown_channel_category' });
        return;
      }
      const saved: string[] = [];
      await withTransaction(async (client) => {
        for (const item of parsed.data.items) {
          const hubCategoryId = await ensureHubCategoryPath(client, item.path, item.hubCategoryId);
          const labels = [item.path[item.path.length - 1] ?? '', item.path.join(' > ')];
          await linkChannelCategory(
            client,
            hubCategoryId,
            parsed.data.platform,
            item.channelCategoryId,
            item.channelCategoryName,
            labels,
            req.user?.id ?? null
          );
          saved.push(hubCategoryId);
        }
      });
      res.status(200).json({ saved });
    } catch (error) {
      next(error);
    }
  }
);

const attributeDraftSchema = z.object({
  channelAttributeId: z.string().min(1),
  channelAttributeName: z.string().min(1),
  required: z.boolean(),
  mode: z.enum(['fixed', 'dynamic', 'manual']),
  fixedValue: z.string().nullable().optional(),
  sourceField: z.string().nullable().optional(),
  valueMaps: z.array(z.object({ hubValue: z.string().min(1), channelValue: z.string().min(1) })).optional(),
});

const saveChannelSchema = z.object({
  channelCategoryId: z.string().min(1),
  channelCategoryName: z.string().min(1),
  applyToChildren: z.boolean().optional(),
  attributes: z.array(attributeDraftSchema),
});

function mappingPlatform(value: unknown): MappingPlatform | null {
  return value === 'nuvemshop' || value === 'mercadolivre' ? value : null;
}

catalogRouter.put(
  '/api/catalog/categories/:id/channels/:platform',
  requireRole('operator', 'admin'),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const platform = req.params.platform;
      if (platform !== 'mercadolivre' && platform !== 'nuvemshop') {
        res.status(400).json({ error: 'invalid_platform' });
        return;
      }
      const parsed = saveChannelSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'invalid_payload' });
        return;
      }
      const drafts = parsed.data.attributes.map((attribute) => ({
        ...attribute,
        fixedValue: attribute.fixedValue ?? null,
        sourceField: attribute.sourceField ?? null,
        valueMaps: attribute.valueMaps ?? [],
      }));
      const targets = await withTransaction(async (client) => {
        const ids = [req.params.id];
        if (parsed.data.applyToChildren) ids.push(...(await descendantHubCategoryIds(client, req.params.id)));
        for (const hubCategoryId of ids) {
          await linkChannelCategory(
            client,
            hubCategoryId,
            platform,
            parsed.data.channelCategoryId,
            parsed.data.channelCategoryName,
            [],
            req.user?.id ?? null
          );
          await replaceAttributeMaps(client, hubCategoryId, platform, drafts);
        }
        return ids;
      });
      const productIds: string[] = [];
      for (const hubCategoryId of targets) {
        const affected = await query<{ id: string }>(
          `SELECT id FROM master_products WHERE catalog_status = 'active' AND hub_category_id = $1`,
          [hubCategoryId]
        );
        productIds.push(...affected.rows.map((row) => row.id));
      }
      if (productIds.length > 0) await recalculateCompleteness(productIds);
      res.status(200).json({ saved: true });
    } catch (error) {
      next(error);
    }
  }
);

catalogRouter.post(
  '/api/catalog/products/:id/cover',
  requireRole('operator', 'admin'),
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const parsed = z.object({ url: z.string().trim().min(8).max(2000) }).safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({ error: 'invalid_payload' });
        return;
      }
      const product = await query<{ id: string; erp_id: string }>(
        `SELECT id, erp_id FROM master_products WHERE id = $1 AND catalog_status = 'active'`,
        [req.params.id]
      );
      const row = product.rows[0];
      if (!row) {
        res.status(404).json({ error: 'not_found' });
        return;
      }
      await query(
        `INSERT INTO product_images (
           master_product_id, source_url, url_normalized, source_platform, is_cover_eligible, rights_status
         ) VALUES ($1, $2, $2, 'bling', true, 'owned')
         ON CONFLICT (master_product_id, url_normalized)
         DO UPDATE SET is_cover_eligible = true, updated_at = now()`,
        [row.id, parsed.data.url]
      );
      await recalculateCompleteness([row.id]);
      const listed = await listCatalog({
        tab: 'todos',
        sku: '',
        name: '',
        brand: '',
        page: 1,
        pageSize: 1,
        erpId: row.erp_id,
      });
      res.status(200).json({
        checklist: listed.items[0]?.checklist ?? null,
        recalculatedOnRead: true,
      });
    } catch (error) {
      next(error);
    }
  }
);

catalogRouter.get('/api/catalog/problems', requireAuth, async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const rows = await query<{
      id: string;
      erp_id: string;
      erp_sku: string;
      name: string | null;
      platform: string;
      job_kind: string;
      created_at: Date | string;
    }>(
      `SELECT j.id, mp.erp_id, mp.erp_sku, mp.name, j.platform, j.job_kind, j.created_at
       FROM push_jobs j
       INNER JOIN master_products mp ON mp.id = j.master_product_id
       WHERE j.status = 'failed'
       ORDER BY j.created_at DESC
       LIMIT 100`
    );
    const total = await query<{ count: number }>(
      `SELECT count(*)::int AS count FROM push_jobs WHERE status = 'failed'`
    );
    res.status(200).json({ total: total.rows[0]?.count ?? 0, items: rows.rows });
  } catch (error) {
    next(error);
  }
});
