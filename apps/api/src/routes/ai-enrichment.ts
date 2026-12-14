import { NextFunction, Request, Response, Router } from 'express';
import { z } from 'zod';
import { requireRole } from '../auth/middleware.js';
import { loadConnectors } from '../connectors/load.js';
import { activeErpConnector } from '../connectors/strategy/factory.js';
import { query, withTransaction } from '../db/pool.js';
import { enqueueAiTestBatch, enqueueDedupScan, enqueueFragileScan, enqueueUsefulBatch, getAiQueue } from '../queues/ai-enrichment-worker.js';

export const aiEnrichmentRouter = Router();
const admin = requireRole('admin');
const reader = requireRole('admin', 'operator');

const QUOTA_GUARD_MESSAGE = 'Sistema de proteção de cota indisponível, tente novamente em instantes';

function isQuotaGuardError(error: unknown): boolean {
  return error instanceof Error && error.message === 'bling_rate_limiter_unavailable';
}

interface SuggestionRow {
  id: string;
  product_id: string;
  erp_id: string;
  product_name: string | null;
  product_sku: string | null;
  suggested_ncm: string | null;
  ncm_justification: string | null;
  suggested_description: string | null;
  suggested_name: string | null;
  name_justification: string | null;
  suggested_tags: string[] | string | null;
  suggested_meta_description: string | null;
  suggested_slug: string | null;
  suggested_weight: number | null;
  suggested_dimensions: string | null;
  suggested_brand: string | null;
  suggested_ean: string | null;
  attributes_justification: string | null;
  model: string;
  status: string;
  created_at: string;
}

async function findSuggestion(id: string): Promise<SuggestionRow | null> {
  const rows = await query<SuggestionRow>(
    `SELECT s.id::text AS id, s.product_id::text AS product_id, mp.erp_id,
            mp.name AS product_name, mp.erp_sku AS product_sku,
            s.suggested_ncm, s.ncm_justification, s.suggested_description,
            s.suggested_name, s.name_justification,
            s.suggested_tags, s.suggested_meta_description, s.suggested_slug,
            s.suggested_weight, s.suggested_dimensions, s.suggested_brand, s.suggested_ean,
            s.attributes_justification,
            s.model, s.status, s.created_at
     FROM ai_enrichment_suggestions s
     INNER JOIN master_products mp ON mp.id = s.product_id
     WHERE s.id = $1
     LIMIT 1`,
    [id]
  );
  return rows.rows[0] ?? null;
}

/**
 * Aprova UMA sugestão: PATCH real no Bling via limitador de cota, depois
 * espelho local + status. Sem transação em volta do HTTP — se o PATCH falhar,
 * nada foi gravado no Bling e a sugestão continua pendente.
 */
async function approveSuggestion(id: string, reviewerId: string | null): Promise<{ id: string; approved: true }> {
  const suggestion = await findSuggestion(id);
  if (!suggestion) throw Object.assign(new Error('Sugestão não encontrada.'), { statusCode: 404 });
  if (suggestion.status !== 'pending') {
    throw Object.assign(new Error(`A sugestão já está com status '${suggestion.status}'.`), { statusCode: 409 });
  }
  const tags =
    typeof suggestion.suggested_tags === 'string'
      ? (JSON.parse(suggestion.suggested_tags) as string[])
      : suggestion.suggested_tags;
  const hasContent =
    suggestion.suggested_ncm ||
    suggestion.suggested_description?.trim() ||
    suggestion.suggested_name?.trim() ||
    (tags?.length ?? 0) > 0 ||
    suggestion.suggested_meta_description?.trim() ||
    suggestion.suggested_slug?.trim() ||
    suggestion.suggested_weight ||
    suggestion.suggested_dimensions?.trim() ||
    suggestion.suggested_brand?.trim() ||
    suggestion.suggested_ean?.trim();
  if (!hasContent) {
    throw Object.assign(new Error('A sugestão não tem conteúdo para gravar.'), { statusCode: 422 });
  }

  await loadConnectors();
  const erp = activeErpConnector();
  if (!erp.updateProductData) {
    throw Object.assign(new Error('O ERP ativo não aceita escrita de cadastro.'), { statusCode: 501 });
  }
  await erp.updateProductData(suggestion.erp_id, {
    ncm: suggestion.suggested_ncm ?? undefined,
    description: suggestion.suggested_description ?? undefined,
    title: suggestion.suggested_name ?? undefined,
    tags: tags ?? undefined,
    metaDescription: suggestion.suggested_meta_description ?? undefined,
    slug: suggestion.suggested_slug ?? undefined,
    weight: suggestion.suggested_weight ?? undefined,
    dimensions: suggestion.suggested_dimensions ?? undefined,
    brand: suggestion.suggested_brand ?? undefined,
    ean: suggestion.suggested_ean ?? undefined,
  });

  await withTransaction(async (client) => {
    await client.query(
      `UPDATE ai_enrichment_suggestions
       SET status = 'approved', reviewed_at = now(), reviewed_by = $2
       WHERE id = $1 AND status = 'pending'`,
      [id, reviewerId]
    );
    if (suggestion.suggested_ncm) {
      await client.query(
        `UPDATE master_products
         SET ncm = $2, ncm_status = 'valid', ncm_validated_at = now(), ncm_validated_by = $3, updated_at = now()
         WHERE id = $1`,
        [suggestion.product_id, suggestion.suggested_ncm, reviewerId]
      );
    }
    if (suggestion.suggested_description?.trim()) {
      await client.query(
        `UPDATE master_products SET description = $2, updated_at = now() WHERE id = $1`,
        [suggestion.product_id, suggestion.suggested_description]
      );
    }
    if (suggestion.suggested_name?.trim()) {
      await client.query(
        `UPDATE master_products SET name = $2, updated_at = now() WHERE id = $1`,
        [suggestion.product_id, suggestion.suggested_name.trim()]
      );
    }
    if ((tags?.length ?? 0) > 0) {
      await client.query(
        `UPDATE master_products SET keywords = $2, updated_at = now() WHERE id = $1`,
        [suggestion.product_id, tags]
      );
    }
    if (suggestion.suggested_meta_description?.trim()) {
      await client.query(
        `UPDATE master_products SET meta_description = $2, updated_at = now() WHERE id = $1`,
        [suggestion.product_id, suggestion.suggested_meta_description.trim()]
      );
    }
    if (suggestion.suggested_slug?.trim()) {
      await client.query(
        `UPDATE master_products SET seo_slug = $2, updated_at = now() WHERE id = $1`,
        [suggestion.product_id, suggestion.suggested_slug.trim()]
      );
    }
    if (suggestion.suggested_brand?.trim()) {
      await client.query(
        `UPDATE master_products SET brand = $2, updated_at = now() WHERE id = $1`,
        [suggestion.product_id, suggestion.suggested_brand.trim()]
      );
    }
    // Peso/dimensões/EAN ficam na variante (default ou a primeira ativa).
    if (suggestion.suggested_weight || suggestion.suggested_dimensions?.trim() || suggestion.suggested_ean?.trim()) {
      const dims = suggestion.suggested_dimensions?.match(/^(\d{1,4})\s*[x×]\s*(\d{1,4})\s*[x×]\s*(\d{1,4})$/);
      const sets: string[] = [];
      const params: unknown[] = [];
      if (suggestion.suggested_weight && suggestion.suggested_weight > 0) {
        params.push(suggestion.suggested_weight);
        sets.push(`net_weight = $${params.length}`);
      }
      if (dims) {
        params.push(Number(dims[1]), Number(dims[2]), Number(dims[3]));
        const base = params.length - 2;
        sets.push(`width = $${base}`, `height = $${base + 1}`, `depth = $${base + 2}`);
      }
      if (suggestion.suggested_ean?.trim()) {
        params.push(suggestion.suggested_ean.trim(), 'valid');
        sets.push(`ean = $${params.length - 1}`, `ean_status = $${params.length}`);
      }
      params.push(suggestion.product_id);
      await client.query(
        `UPDATE product_variants SET ${sets.join(', ')}, updated_at = now()
         WHERE id = (
           SELECT id FROM product_variants
           WHERE master_product_id = $${params.length} AND variant_status <> 'discontinued'
           ORDER BY is_default DESC, erp_sku ASC LIMIT 1
         )`,
        params
      );
    }
  });
  return { id, approved: true };
}

aiEnrichmentRouter.post('/api/admin/ai/enrich-test-batch', admin, async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const result = await enqueueAiTestBatch();
    res.status(202).json(result);
  } catch (error) {
    next(error);
  }
});

aiEnrichmentRouter.get('/api/admin/ai/suggestions', reader, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const status = ['pending', 'approved', 'rejected'].includes(String(req.query.status))
      ? String(req.query.status)
      : 'pending';
    const rows = await query<SuggestionRow>(
      `SELECT s.id::text AS id, s.product_id::text AS product_id, mp.erp_id,
              mp.name AS product_name, mp.erp_sku AS product_sku,
              s.suggested_ncm, s.ncm_justification, s.suggested_description,
              s.suggested_name, s.name_justification,
              s.suggested_tags, s.suggested_meta_description, s.suggested_slug,
              s.suggested_weight, s.suggested_dimensions, s.suggested_brand, s.suggested_ean,
              s.attributes_justification,
              s.model, s.status, s.created_at
       FROM ai_enrichment_suggestions s
       INNER JOIN master_products mp ON mp.id = s.product_id
       WHERE s.status = $1
       ORDER BY s.created_at ASC
       LIMIT 200`,
      [status]
    );
    res.status(200).json({ items: rows.rows, status });
  } catch (error) {
    next(error);
  }
});

aiEnrichmentRouter.post('/api/admin/ai/suggestions/approve-batch', admin, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const ids = Array.isArray(req.body?.ids)
      ? req.body.ids.map((id: unknown) => String(id)).filter((id: string) => id.length > 0).slice(0, 100)
      : [];
    if (ids.length === 0) {
      res.status(400).json({ error: 'ids_required', message: 'Envie ao menos uma sugestão para aprovar.' });
      return;
    }
    const reviewerId = req.user?.id ?? null;
    const results: Array<{ id: string; approved?: true; error?: string }> = [];
    for (const id of ids) {
      try {
        results.push(await approveSuggestion(id, reviewerId));
      } catch (error) {
        results.push({ id, error: error instanceof Error ? error.message : String(error) });
      }
    }
    res.status(200).json({ results, approved: results.filter((r) => r.approved).length });
  } catch (error) {
    next(error);
  }
});

aiEnrichmentRouter.post('/api/admin/ai/suggestions/:id/approve', admin, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const result = await approveSuggestion(String(req.params.id), req.user?.id ?? null);
    res.status(200).json(result);
  } catch (error) {
    if (isQuotaGuardError(error)) {
      res.status(503).json({ error: 'quota_guard_unavailable', message: QUOTA_GUARD_MESSAGE });
      return;
    }
    const statusCode = (error as { statusCode?: number }).statusCode;
    if (statusCode) {
      res.status(statusCode).json({ error: 'suggestion_error', message: (error as Error).message });
      return;
    }
    next(error);
  }
});

// ---------------------------------------------------------------------------
// Saneamento: varreduras de duplicidade/fragilidade e arquivamento local.
// ---------------------------------------------------------------------------

aiEnrichmentRouter.post('/api/admin/ai/dedup-scan', admin, async (_req: Request, res: Response, next: NextFunction) => {
  try {
    res.status(202).json(await enqueueDedupScan());
  } catch (error) {
    next(error);
  }
});

aiEnrichmentRouter.post('/api/admin/ai/fragile-scan', admin, async (_req: Request, res: Response, next: NextFunction) => {
  try {
    res.status(202).json(await enqueueFragileScan());
  } catch (error) {
    next(error);
  }
});

aiEnrichmentRouter.post('/api/admin/ai/enrich-useful-batch', admin, async (_req: Request, res: Response, next: NextFunction) => {
  try {
    res.status(202).json(await enqueueUsefulBatch());
  } catch (error) {
    next(error);
  }
});

/** Lote em escala: ativos, não arquivados, sem NCM ou sem descrição — até AI_BATCH_SIZE. */
aiEnrichmentRouter.post('/api/admin/ai/enrich-batch-catalog', admin, async (_req: Request, res: Response, next: NextFunction) => {
  try {
    res.status(202).json(await enqueueAiTestBatch());
  } catch (error) {
    next(error);
  }
});

/** Backlog de enriquecimento: quantos ativos faltam NCM/descrição e sugestões aguardando aprovação. */
aiEnrichmentRouter.get('/api/ai/backlog', reader, async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const rows = await query<{
      total: number; missing_ncm: number; missing_description: number; backlog: number;
    }>(
      `SELECT count(*)::int AS total,
              count(*) FILTER (WHERE mp.ncm IS NULL OR trim(mp.ncm) = '')::int AS missing_ncm,
              count(*) FILTER (WHERE mp.description IS NULL OR trim(mp.description) = '')::int AS missing_description,
              count(*) FILTER (WHERE (mp.ncm IS NULL OR trim(mp.ncm) = ''
                                    OR mp.description IS NULL OR trim(mp.description) = '')
                               AND mp.id NOT IN (
                                 SELECT product_id FROM ai_enrichment_suggestions WHERE status = 'pending'
                               ))::int AS backlog
       FROM master_products mp
       WHERE mp.catalog_status = 'active' AND mp.archived_at IS NULL`
    );
    const pending = await query<{ count: number }>(
      `SELECT count(*)::int AS count FROM ai_enrichment_suggestions WHERE status = 'pending'`
    );
    const row = rows.rows[0] ?? { total: 0, missing_ncm: 0, missing_description: 0, backlog: 0 };
    const pendingCount = pending.rows[0]?.count ?? 0;
    // Backlog efetivo = ainda não enfileirado + já aguardando aprovação.
    const effectiveBacklog = row.backlog + pendingCount;
    const progressPct = row.total === 0 ? 100 : Math.round((1000 * (row.total - effectiveBacklog)) / row.total) / 10;
    res.json({
      totalActive: row.total,
      missingNcm: row.missing_ncm,
      missingDescription: row.missing_description,
      pendingSuggestions: pendingCount,
      backlog: effectiveBacklog,
      progressPct,
    });
  } catch (error) {
    next(error);
  }
});

/** Saúde da fila de IA: contadores BullMQ + falhas agrupadas + sugestões pendentes. */
aiEnrichmentRouter.get('/api/admin/ai/queue-health', admin, async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const [deadLetters, deadErrors, suggestions] = await Promise.all([
      query<{ status: string; count: number }>(
        `SELECT status, count(*)::int AS count FROM dead_letters
         WHERE queue = 'ai-enrichment-queue' GROUP BY status`
      ),
      query<{ error: string; count: number }>(
        `SELECT error, count(*)::int AS count
         FROM dead_letters WHERE queue = 'ai-enrichment-queue' AND status = 'open'
         GROUP BY error ORDER BY count DESC LIMIT 5`
      ),
      query<{ total: number; with_ncm: number; with_description: number }>(
        `SELECT count(*)::int AS total,
                count(suggested_ncm)::int AS with_ncm,
                count(suggested_description)::int AS with_description
         FROM ai_enrichment_suggestions WHERE status = 'pending'`
      ),
    ]);
    let counts: Record<string, number> | null = null;
    try {
      counts = await Promise.race([
        getAiQueue().getJobCounts('waiting', 'active', 'completed', 'failed', 'delayed'),
        new Promise<never>((_resolve, reject) => setTimeout(() => reject(new Error('redis timeout')), 3_000)),
      ]);
    } catch {
      counts = null; // Redis indisponível — devolvemos o que o banco sabe
    }
    res.json({
      queue: 'ai-enrichment-queue',
      available: counts !== null,
      counts: counts ?? {},
      deadLetters: deadLetters.rows,
      topErrors: deadErrors.rows.map((row) => ({ error: (row.error ?? '').split('\n')[0], count: row.count })),
      pendingSuggestions: suggestions.rows[0] ?? { total: 0, with_ncm: 0, with_description: 0 },
    });
  } catch (error) {
    next(error);
  }
});

interface SaneamentoDuplicateRow {
  alert_id: string;
  product_id: string;
  erp_id: string;
  name: string | null;
  erp_sku: string | null;
  conflict_type: string;
  other_product_id: string | null;
  other_erp_id: string | null;
  other_name: string | null;
  other_sku: string | null;
  ai_verdict: string | null;
  ai_justification: string | null;
}

interface SaneamentoFragileRow {
  candidate_id: string;
  product_id: string;
  name: string | null;
  erp_sku: string | null;
  criteria_count: number;
  criteria: string[];
  ai_verdict: string | null;
  ai_justification: string | null;
}

/** Lista o par canônico de cada duplicidade aberta e os frágeis aguardando decisão. */
aiEnrichmentRouter.get('/api/admin/ai/saneamento', reader, async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const duplicates = await query<SaneamentoDuplicateRow>(
      `SELECT a.id::text AS alert_id, a.product_id::text AS product_id,
              mp.erp_id, mp.name, mp.erp_sku, a.conflict_type,
              other.id::text AS other_product_id, other.erp_id AS other_erp_id,
              other.name AS other_name, other.erp_sku AS other_sku,
              a.ai_verdict, a.ai_justification
       FROM duplicate_alerts a
       JOIN master_products mp ON mp.id = a.product_id
       LEFT JOIN master_products other ON other.erp_id = a.external_id
       WHERE a.status = 'open'
         AND a.conflict_type IN ('erp_sku', 'erp_ean')
         AND mp.archived_at IS NULL
         AND mp.erp_id < a.external_id
       ORDER BY a.ai_verdict IS NULL, a.created_at
       LIMIT 200`
    );
    const fragile = await query<SaneamentoFragileRow>(
      `SELECT c.id::text AS candidate_id, c.product_id::text AS product_id,
              mp.name, mp.erp_sku, c.criteria_count, c.criteria,
              c.ai_verdict, c.ai_justification
       FROM catalog_fragile_candidates c
       JOIN master_products mp ON mp.id = c.product_id
       WHERE c.status = 'pending'
         AND mp.archived_at IS NULL
       ORDER BY c.ai_verdict = 'disposable' DESC, c.criteria_count DESC, c.created_at
       LIMIT 200`
    );
    res.status(200).json({ duplicates: duplicates.rows, fragile: fragile.rows });
  } catch (error) {
    next(error);
  }
});

const archiveSchema = z.object({
  productIds: z.array(z.string().uuid()).min(1).max(500),
  inactivateInErp: z.boolean().optional().default(false),
});

/**
 * Arquivamento em lote: UPDATE local em master_products + fecha o candidato
 * frágil. O ERP só é tocado se um admin passar inactivateInErp=true —
 * operador pedindo inativação recebe 403 em vez de ignorar o flag.
 */
aiEnrichmentRouter.post('/api/admin/ai/saneamento/archive', reader, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const parsed = archiveSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'invalid_payload', message: 'Envie productIds (uuid) para arquivar.' });
      return;
    }
    const { productIds, inactivateInErp } = parsed.data;
    if (inactivateInErp && !req.user?.roles?.includes('admin')) {
      res.status(403).json({ error: 'admin_required', message: 'Inativar no ERP exige perfil admin.' });
      return;
    }

    let erpCalls = 0;
    if (inactivateInErp) {
      await loadConnectors();
      const erp = activeErpConnector();
      if (!erp.updateProductData) {
        res.status(501).json({ error: 'erp_readonly', message: 'O ERP ativo não aceita escrita de cadastro.' });
        return;
      }
      const targets = await query<{ erp_id: string }>(
        `SELECT erp_id FROM master_products WHERE archived_at IS NULL AND id IN (${productIds.map((_, i) => `$${i + 1}`).join(',')})`,
        productIds
      );
      for (const target of targets.rows) {
        await erp.updateProductData(target.erp_id, { status: 'I' });
        erpCalls += 1;
      }
    }

    const archived = await withTransaction(async (client) => {
      let count = 0;
      for (const productId of productIds) {
        const updated = await client.query<{ id: string }>(
          `UPDATE master_products SET archived_at = COALESCE(archived_at, now()), updated_at = now()
           WHERE id = $1 AND archived_at IS NULL
           RETURNING id::text AS id`,
          [productId]
        );
        if (!updated.rows[0]) continue;
        count += 1;
        await client.query(
          `UPDATE catalog_fragile_candidates SET status = 'archived', reviewed_at = now()
           WHERE product_id = $1 AND status = 'pending'`,
          [productId]
        );
        await client.query(
          `UPDATE duplicate_alerts SET status = 'merged', resolved_at = now()
           WHERE status = 'open' AND conflict_type IN ('erp_sku','erp_ean') AND product_id = $1`,
          [productId]
        );
      }
      return count;
    });
    res.status(200).json({ archived, erpCalls });
  } catch (error) {
    if (isQuotaGuardError(error)) {
      res.status(503).json({ error: 'quota_guard_unavailable', message: QUOTA_GUARD_MESSAGE });
      return;
    }
    next(error);
  }
});

/**
 * "Arquivar Todos os Descartáveis": arquiva em lote, localmente, todos os
 * candidatos frágeis pendentes que a IA classificou como descartáveis.
 * O ERP só é tocado se um admin passar inactivateInErp=true.
 */
aiEnrichmentRouter.post('/api/admin/ai/saneamento/archive-disposable', reader, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const parsed = z.object({ inactivateInErp: z.boolean().optional().default(false) }).safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ error: 'invalid_payload' });
      return;
    }
    if (parsed.data.inactivateInErp && !req.user?.roles?.includes('admin')) {
      res.status(403).json({ error: 'admin_required', message: 'Inativar no ERP exige perfil admin.' });
      return;
    }
    const targets = await query<{ product_id: string; erp_id: string }>(
      `SELECT c.product_id::text AS product_id, mp.erp_id
       FROM catalog_fragile_candidates c
       JOIN master_products mp ON mp.id = c.product_id
       WHERE c.status = 'pending' AND c.ai_verdict = 'disposable' AND mp.archived_at IS NULL`
    );

    let erpCalls = 0;
    if (parsed.data.inactivateInErp) {
      await loadConnectors();
      const erp = activeErpConnector();
      if (!erp.updateProductData) {
        res.status(501).json({ error: 'erp_readonly', message: 'O ERP ativo não aceita escrita de cadastro.' });
        return;
      }
      for (const target of targets.rows) {
        await erp.updateProductData(target.erp_id, { status: 'I' });
        erpCalls += 1;
      }
    }

    const archived = await withTransaction(async (client) => {
      let count = 0;
      for (const target of targets.rows) {
        const updated = await client.query<{ id: string }>(
          `UPDATE master_products SET archived_at = COALESCE(archived_at, now()), updated_at = now()
           WHERE id = $1 AND archived_at IS NULL
           RETURNING id::text AS id`,
          [target.product_id]
        );
        if (!updated.rows[0]) continue;
        count += 1;
        await client.query(
          `UPDATE catalog_fragile_candidates SET status = 'archived', reviewed_at = now()
           WHERE product_id = $1 AND status = 'pending'`,
          [target.product_id]
        );
        await client.query(
          `UPDATE duplicate_alerts SET status = 'merged', resolved_at = now()
           WHERE status = 'open' AND conflict_type IN ('erp_sku','erp_ean') AND product_id = $1`,
          [target.product_id]
        );
      }
      return count;
    });
    res.status(200).json({ archived, erpCalls });
  } catch (error) {
    if (isQuotaGuardError(error)) {
      res.status(503).json({ error: 'quota_guard_unavailable', message: QUOTA_GUARD_MESSAGE });
      return;
    }
    next(error);
  }
});

aiEnrichmentRouter.post('/api/admin/ai/suggestions/:id/reject', admin, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const updated = await query<{ id: string }>(
      `UPDATE ai_enrichment_suggestions
       SET status = 'rejected', reviewed_at = now(), reviewed_by = $2
       WHERE id = $1 AND status = 'pending'
       RETURNING id::text AS id`,
      [String(req.params.id), req.user?.id ?? null]
    );
    if (!updated.rows[0]) {
      res.status(404).json({ error: 'not_found', message: 'Sugestão pendente não encontrada.' });
      return;
    }
    res.status(200).json({ id: updated.rows[0].id, rejected: true });
  } catch (error) {
    next(error);
  }
});
