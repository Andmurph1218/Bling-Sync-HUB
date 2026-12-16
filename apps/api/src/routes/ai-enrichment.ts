import { NextFunction, Request, Response, Router } from 'express';
import { z } from 'zod';
import { requireRole } from '../auth/middleware.js';
import { loadConnectors } from '../connectors/load.js';
import { activeErpConnector } from '../connectors/strategy/factory.js';
import { query, withTransaction } from '../db/pool.js';
import {
  enqueueAiTestBatch,
  enqueueDedupScan,
  enqueueFragileScan,
  enqueueUsefulBatch,
  getAiQueue,
  pollGeminiBatchesNow,
} from '../queues/ai-enrichment-worker.js';
import { env } from '../config/env.js';
import { logger } from '../lib/logger.js';
import { enqueueApprovalBatch, enqueueResendBatch, enqueueShortResendBatch, getApprovalBatchStatus } from '../queues/ai-approval-worker.js';
import { approveSuggestion, brokenFormatReason, EMPTY_COMPOSITION_MESSAGE } from '../services/ai-approval.service.js';
import { runDuplicateScan } from '../services/duplicate-detector.service.js';
import { brokenFormatProductIds } from '../services/broken-format.service.js';
import { estimateCostBrl, GeminiUsageUnavailableError, grantGeminiCapOverride, nextPacificMidnight, usageAlerts } from '../services/gemini-usage.service.js';
import { BatchInProgressError } from '../services/gemini-batch.service.js';
import type { SuggestionRow } from '../services/ai-approval.service.js';

export const aiEnrichmentRouter = Router();
const admin = requireRole('admin');
const reader = requireRole('admin', 'operator');

const QUOTA_GUARD_MESSAGE = 'Sistema de proteção de cota indisponível, tente novamente em instantes';

function isQuotaGuardError(error: unknown): boolean {
  return error instanceof Error && error.message === 'bling_rate_limiter_unavailable';
}

aiEnrichmentRouter.post('/api/admin/ai/enrich-test-batch', admin, async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const result = await enqueueAiTestBatch();
    res.status(202).json(result);
  } catch (error) {
    if (error instanceof BatchInProgressError) {
      res.status(409).json({ error: 'batch_in_progress', message: error.message, jobs: error.jobs });
      return;
    }
    next(error);
  }
});

/** Predicados das abas do painel — espelham hasTabContent() do frontend. */
const TAB_FILTERS: Record<string, string> = {
  fiscal: `(s.suggested_ncm IS NOT NULL OR COALESCE(trim(s.suggested_description), '') <> '' OR COALESCE(trim(s.suggested_short_description), '') <> '')`,
  seo: `(s.suggested_tags IS NOT NULL
         OR COALESCE(trim(s.suggested_meta_description), '') <> ''
         OR COALESCE(trim(s.suggested_slug), '') <> '')`,
  name: `COALESCE(trim(s.suggested_name), '') <> ''`,
  attributes: `(s.suggested_weight IS NOT NULL
                OR COALESCE(trim(s.suggested_dimensions), '') <> ''
                OR COALESCE(trim(s.suggested_brand), '') <> ''
                OR COALESCE(trim(s.suggested_ean), '') <> '')`,
};
const SUGGESTION_TABS = Object.keys(TAB_FILTERS);

function suggestionTabFilter(tab: string | undefined): string | null {
  return tab && TAB_FILTERS[tab] ? TAB_FILTERS[tab] : null;
}

/**
 * Sugestões de produto com cadastro quebrado no Bling ficam fora da Aprovação
 * IA (lista, contadores e "aprovar todos"): seguem 'pending', mas vivem na aba
 * "Cadastro Quebrado no Bling". Quando o sync corrige o cadastro, voltam.
 */
const NOT_BROKEN = (param: number) => `NOT (s.product_id::text = ANY($${param}::text[]))`;

/** Contagens REAIS por aba (sem LIMIT) — os números exibidos nas abas do painel. */
async function pendingSuggestionCounts(brokenIds: string[]): Promise<Record<string, number>> {
  const rows = await query<Record<string, number>>(
    `SELECT ${SUGGESTION_TABS.map(
      (tab) => `count(*) FILTER (WHERE ${TAB_FILTERS[tab]})::int AS ${tab}`
    ).join(',\n       ')}
     FROM ai_enrichment_suggestions s
     WHERE s.status = 'pending' AND ${NOT_BROKEN(1)}`,
    [brokenIds]
  );
  return rows.rows[0] ?? { fiscal: 0, seo: 0, name: 0, attributes: 0 };
}

/** Todos os ids pendentes de uma aba — usado pelo approveAll (sem expor ao HTTP). */
async function pendingSuggestionIds(tab: string | null): Promise<string[]> {
  const filter = suggestionTabFilter(tab ?? undefined);
  const rows = await query<{ id: string }>(
    `SELECT s.id::text AS id
     FROM ai_enrichment_suggestions s
     WHERE s.status = 'pending' AND ${NOT_BROKEN(1)} ${filter ? `AND ${filter}` : ''}
     ORDER BY s.created_at`,
    [await brokenFormatProductIds()]
  );
  return rows.rows.map((row) => row.id);
}

aiEnrichmentRouter.get('/api/admin/ai/suggestions', reader, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const status = ['pending', 'approved', 'rejected'].includes(String(req.query.status))
      ? String(req.query.status)
      : 'pending';
    const tab = suggestionTabFilter(req.query.tab ? String(req.query.tab) : undefined);
    const page = Math.max(1, Math.floor(Number(req.query.page)) || 1);
    const pageSize = Math.min(200, Math.max(1, Math.floor(Number(req.query.pageSize)) || 50));
    const brokenIds = status === 'pending' ? await brokenFormatProductIds() : [];
    const where = `WHERE s.status = $1 AND ${NOT_BROKEN(2)} ${tab ? `AND ${tab}` : ''}`;

    const [rows, total, counts] = await Promise.all([
      query<SuggestionRow>(
        `SELECT s.id::text AS id, s.product_id::text AS product_id, mp.erp_id,
                mp.name AS product_name, mp.erp_sku AS product_sku,
                s.suggested_ncm, s.ncm_justification, s.suggested_description, s.suggested_short_description,
                mp.short_description AS current_short_description,
                s.suggested_name, s.name_justification,
                s.suggested_tags, s.suggested_meta_description, s.suggested_slug,
                s.suggested_weight, s.suggested_dimensions, s.suggested_brand, s.suggested_ean,
                s.attributes_justification,
                s.model, s.status, s.created_at
         FROM ai_enrichment_suggestions s
         INNER JOIN master_products mp ON mp.id = s.product_id
         ${where}
         ORDER BY s.created_at ASC
         LIMIT $3 OFFSET $4`,
        [status, brokenIds, pageSize, (page - 1) * pageSize]
      ),
      query<{ total: number }>(
        `SELECT count(*)::int AS total FROM ai_enrichment_suggestions s ${where}`,
        [status, brokenIds]
      ),
      status === 'pending' ? pendingSuggestionCounts(brokenIds) : Promise.resolve(null),
    ]);
    const totalCount = total.rows[0]?.total ?? 0;
    res.status(200).json({
      items: rows.rows,
      status,
      total: totalCount,
      page,
      pageSize,
      totalPages: Math.max(1, Math.ceil(totalCount / pageSize)),
      counts,
      brokenFormat: status === 'pending' ? brokenIds.length : null,
    });
  } catch (error) {
    next(error);
  }
});

/**
 * Aprovação em massa assíncrona: valida, cria ai_approval_batches e enfileira
 * na ai-approval-queue (3 PATCHes/s no Bling). Responde 202 na hora — o
 * progresso vem de GET /api/admin/ai/approval-status.
 * Body: { ids?: string[] } OU { approveAll: true, tab: 'fiscal|seo|name|attributes' }.
 */
aiEnrichmentRouter.post('/api/admin/ai/suggestions/approve-batch', admin, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const body = z.object({
      ids: z.array(z.string().uuid()).max(20_000).optional(),
      approveAll: z.boolean().optional(),
      tab: z.enum(['fiscal', 'seo', 'name', 'attributes']).optional(),
    }).safeParse(req.body ?? {});
    if (!body.success) {
      res.status(400).json({ error: 'invalid_payload', message: 'Envie ids (uuid) ou approveAll com uma aba válida.' });
      return;
    }
    const { ids, approveAll, tab } = body.data;
    let suggestionIds: string[];
    if (approveAll) {
      suggestionIds = await pendingSuggestionIds(tab ?? null);
    } else if (ids?.length) {
      suggestionIds = ids;
    } else {
      res.status(400).json({ error: 'ids_required', message: 'Envie ao menos uma sugestão para aprovar.' });
      return;
    }
    const result = await enqueueApprovalBatch(suggestionIds, tab ?? null, req.user?.id ?? null);
    res.status(202).json({ accepted: true, batchId: result.batchId, queued: result.queued, skipped: result.skipped });
  } catch (error) {
    next(error);
  }
});

/** Quantas descrições aprovadas ainda não chegaram ao Bling e quantas já foram reenviadas. */
aiEnrichmentRouter.get('/api/admin/ai/resend-descriptions', reader, async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const rows = await query<{ needs_resend: number; resent: number }>(
      `SELECT count(*) FILTER (WHERE bling_sync_status = 'needs_resend')::int AS needs_resend,
              count(*) FILTER (WHERE bling_sync_status = 'resent')::int AS resent
       FROM ai_enrichment_suggestions WHERE status = 'approved'`
    );
    res.json({ needsResend: rows.rows[0]?.needs_resend ?? 0, resent: rows.rows[0]?.resent ?? 0 });
  } catch (error) {
    next(error);
  }
});

/**
 * Reenvio das descrições 'needs_resend' pela ai-approval-queue (3 req/s): só
 * `descricaoComplementar`. `ids` restringe a poucos itens (validação antes do
 * lote em massa); sem ids, envia até `limit`. Responde 202 com o batchId.
 */
aiEnrichmentRouter.post('/api/admin/ai/resend-descriptions', admin, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const body = z.object({
      ids: z.array(z.string().uuid()).min(1).max(20_000).optional(),
      limit: z.number().int().min(1).max(20_000).optional(),
    }).safeParse(req.body ?? {});
    if (!body.success) {
      res.status(400).json({ error: 'invalid_payload', message: 'Envie ids (uuid) ou um limit entre 1 e 20.000.' });
      return;
    }
    if (!body.data.ids && !body.data.limit) {
      res.status(400).json({ error: 'limit_required', message: 'Informe ids ou limit — o reenvio em massa exige um teto explícito.' });
      return;
    }
    const result = await enqueueResendBatch(body.data, req.user?.id ?? null);
    res.status(202).json({ accepted: true, ...result });
  } catch (error) {
    next(error);
  }
});

/** Quantas aprovadas ainda não tiveram a descrição curta tratada e o resultado das tratadas. */
aiEnrichmentRouter.get('/api/admin/ai/resend-short-descriptions', reader, async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const rows = await query<{ pending: number; sent: number; kept: number; rejected: number }>(
      `SELECT count(*) FILTER (WHERE bling_short_sync_status IS NULL)::int AS pending,
              count(*) FILTER (WHERE bling_short_sync_status = 'sent')::int AS sent,
              count(*) FILTER (WHERE bling_short_sync_status = 'kept')::int AS kept,
              count(*) FILTER (WHERE bling_short_sync_status = 'rejected_local')::int AS rejected
       FROM ai_enrichment_suggestions
       WHERE status = 'approved' AND suggested_description IS NOT NULL AND trim(suggested_description) <> ''`
    );
    const row = rows.rows[0];
    res.json({ pending: row?.pending ?? 0, sent: row?.sent ?? 0, kept: row?.kept ?? 0, rejectedLocal: row?.rejected ?? 0 });
  } catch (error) {
    next(error);
  }
});

/**
 * Reenvio da descricaoCurta (texto puro) para sugestões já aprovadas, pela
 * ai-approval-queue (3 req/s). Nunca sobrescreve curta existente: lê o produto
 * no Bling antes e só grava quando está vazia. Exige `ids` ou `limit`. 202.
 */
aiEnrichmentRouter.post('/api/admin/ai/resend-short-descriptions', admin, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const body = z.object({
      ids: z.array(z.string().uuid()).min(1).max(20_000).optional(),
      limit: z.number().int().min(1).max(20_000).optional(),
    }).safeParse(req.body ?? {});
    if (!body.success) {
      res.status(400).json({ error: 'invalid_payload', message: 'Envie ids (uuid) ou um limit entre 1 e 20.000.' });
      return;
    }
    if (!body.data.ids && !body.data.limit) {
      res.status(400).json({ error: 'limit_required', message: 'Informe ids ou limit — o reenvio em massa exige um teto explícito.' });
      return;
    }
    const result = await enqueueShortResendBatch(body.data, req.user?.id ?? null);
    res.status(202).json({ accepted: true, ...result });
  } catch (error) {
    next(error);
  }
});

/**
 * CSV dos cadastros que o Bling recusa em qualquer PATCH: `V` sem variações e
 * `E` sem componentes. Junta o que o snapshot local mostra com o que o Bling
 * já recusou de fato (o snapshot pode estar desatualizado). O operador corrige
 * no Bling — o HUB não altera `formato`.
 */
async function brokenFormatProductsCsv(_req: Request, res: Response, next: NextFunction): Promise<void> {
  try {
    const snapshot = await query<{ erp_id: string; erp_sku: string | null; name: string | null; formato: string | null; variacoes: unknown; estrutura: unknown }>(
      `SELECT mp.erp_id, mp.erp_sku, mp.name,
              mp.last_bling_snapshot->>'formato' AS formato,
              mp.last_bling_snapshot->'variacoes' AS variacoes,
              mp.last_bling_snapshot->'estrutura' AS estrutura
       FROM master_products mp
       WHERE mp.catalog_status = 'active' AND mp.archived_at IS NULL
         AND mp.last_bling_snapshot->>'formato' IN ('V', 'E')`
    );
    const rejected = await query<{ erp_id: string; erp_sku: string | null; name: string | null; formato: string | null; error: string }>(
      `SELECT DISTINCT mp.erp_id, mp.erp_sku, mp.name, mp.last_bling_snapshot->>'formato' AS formato, i.error
       FROM ai_approval_batch_items i
       JOIN ai_enrichment_suggestions s ON s.id = i.suggestion_id
       JOIN master_products mp ON mp.id = s.product_id
       WHERE i.status = 'failed' AND mp.catalog_status = 'active' AND mp.archived_at IS NULL
         AND (i.error LIKE 'Obrigat%varia%' OR i.error LIKE '%Obrigat%componente%')`
    );
    const byErpId = new Map<string, { erp_id: string; erp_sku: string | null; name: string | null; formato: string; motivo: string }>();
    for (const row of snapshot.rows) {
      const reason = brokenFormatReason(row.formato, row.variacoes, row.estrutura);
      if (!reason) continue;
      byErpId.set(row.erp_id, {
        ...row,
        formato: row.formato ?? '',
        motivo: reason === EMPTY_COMPOSITION_MESSAGE ? 'Com composição sem componentes' : 'Com variações sem variações',
      });
    }
    for (const row of rejected.rows) {
      if (byErpId.has(row.erp_id)) continue;
      const composition = /componente/i.test(row.error);
      byErpId.set(row.erp_id, {
        ...row,
        formato: row.formato ?? (composition ? 'E' : 'V'),
        motivo: composition ? 'Bling recusou: sem componentes' : 'Bling recusou: sem variações',
      });
    }
    const cell = (value: string | null) => {
      const text = (value ?? '').replace(/\r?\n/g, ' ');
      return /[;"]/.test(text) ? `"${text.replace(/"/g, '""')}"` : text;
    };
    const rows = [...byErpId.values()].sort((a, b) => (a.erp_sku ?? '').localeCompare(b.erp_sku ?? ''));
    const csv = [
      'erp_id;sku;nome;formato;motivo',
      ...rows.map((row) => [row.erp_id, row.erp_sku, row.name, row.formato, row.motivo].map(cell).join(';')),
    ].join('\r\n');
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="produtos-formato-quebrado.csv"');
    res.status(200).send(`\uFEFF${csv}\r\n`);
  } catch (error) {
    next(error);
  }
}

aiEnrichmentRouter.get('/api/admin/catalog/broken-format-products.csv', reader, brokenFormatProductsCsv);
/** Caminho antigo mantido para links já distribuídos. */
aiEnrichmentRouter.get('/api/admin/catalog/empty-variation-parents.csv', reader, brokenFormatProductsCsv);

/** Progresso do lote de aprovação (polling da UI). Sem batchId devolve o mais recente. */
aiEnrichmentRouter.get('/api/admin/ai/approval-status', reader, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const batchId = req.query.batchId ? String(req.query.batchId) : undefined;
    const status = await getApprovalBatchStatus(batchId);
    if (!status) {
      res.status(404).json({ error: 'not_found', message: 'Nenhum lote de aprovação encontrado.' });
      return;
    }
    res.status(200).json(status);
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

/**
 * Consumo do Gemini hoje (dia do Pacífico) contra o hard cap, custo estimado e
 * alertas: 80% do limite e custo > 2x a média dos últimos 7 dias.
 */
aiEnrichmentRouter.get('/api/admin/ai/usage', reader, async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const alerts = await usageAlerts();
    res.json({
      day: alerts.today.day,
      calls: alerts.today.calls,
      tokens: alerts.today.tokens,
      inputTokens: alerts.today.input + alerts.today.batchInput,
      outputTokens: alerts.today.output + alerts.today.batchOutput,
      cachedTokens: alerts.today.cached,
      costBrl: alerts.today.costBrl,
      limits: { calls: env.AI_DAILY_CALL_LIMIT, tokens: env.AI_DAILY_TOKEN_LIMIT },
      pctCalls: alerts.pctCalls,
      pctTokens: alerts.pctTokens,
      near: alerts.near,
      capReached: alerts.capReached,
      anomaly: alerts.anomaly,
      batchFallback: alerts.batchFallback,
      average7dBrl: alerts.average7dBrl,
      last7: alerts.last7.map((day) => ({ day: day.day, calls: day.calls, costBrl: day.costBrl })),
      resumeAt: alerts.capReached ? nextPacificMidnight().toISOString() : null,
      resetAt: nextPacificMidnight().toISOString(),
      autoEnrich: env.AUTO_ENRICH_DAILY,
      batchSize: env.AI_BATCH_SIZE,
    });
  } catch (error) {
    if (error instanceof GeminiUsageUnavailableError) {
      res.status(503).json({ error: 'usage_unavailable', message: error.message });
      return;
    }
    next(error);
  }
});

/** Verifica agora os lotes da Batch API (o polling automático roda de hora em hora). */
aiEnrichmentRouter.post('/api/admin/ai/batches/poll', admin, async (_req: Request, res: Response, next: NextFunction) => {
  try {
    res.json(await pollGeminiBatchesNow());
  } catch (error) {
    next(error);
  }
});

/**
 * Scan de duplicidade sob demanda (o mesmo que roda a cada 6h). Pares fechados
 * com veredito dentro de DEDUP_VERDICT_TTL_DAYS não são reabertos;
 * `?force=true` ignora essa memória e reprocessa tudo.
 */
aiEnrichmentRouter.post('/api/admin/duplicates/scan', admin, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const force = String(req.query.force ?? '').toLowerCase() === 'true';
    const result = await runDuplicateScan({ force });
    if (!result) {
      res.status(409).json({ error: 'scan_running', message: 'Outro scan de duplicidade já está em andamento.' });
      return;
    }
    res.json({ force, ...result });
  } catch (error) {
    next(error);
  }
});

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

aiEnrichmentRouter.post('/api/admin/ai/enrich-useful-batch', admin, async (req: Request, res: Response, next: NextFunction) => {
  try {
    if (req.query.force === 'true') await forceCapOverride(req, 'ai_enrich_force_useful_batch');
    res.status(202).json(await enqueueUsefulBatch());
  } catch (error) {
    next(error);
  }
});

/** `?force=true`: crédito extra no hard cap do dia + trilha em admin_audit_log. */
async function forceCapOverride(req: Request, action: string): Promise<void> {
  const override = await grantGeminiCapOverride(env.AI_BATCH_SIZE, env.AI_BATCH_SIZE * 1500);
  await query(
    `INSERT INTO admin_audit_log (actor_id, actor_name, action, details)
     VALUES ($1, $2, $3, $4)`,
    [
      req.user?.id ?? null,
      req.user?.name ?? req.user?.email ?? null,
      action,
      JSON.stringify({
        batchSize: env.AI_BATCH_SIZE,
        extraCalls: override.extraCalls,
        extraTokens: override.extraTokens,
        estimatedCostBrlMin: estimateCostBrl({ calls: 0, tokens: 0, input: 0, output: 0, cached: 0, batchInput: env.AI_BATCH_SIZE * 200, batchOutput: env.AI_BATCH_SIZE * 250 }),
        estimatedCostBrlMax: estimateCostBrl({ calls: 0, tokens: 0, input: 0, output: 0, cached: 0, batchInput: env.AI_BATCH_SIZE * 500, batchOutput: env.AI_BATCH_SIZE * 600 }),
      }),
    ]
  );
  logger.warn('Lote de enriquecimento forçado acima do hard cap do Gemini', {
    actor: req.user?.email ?? req.user?.id ?? 'desconhecido',
    action,
    batchSize: env.AI_BATCH_SIZE,
    extraCalls: override.extraCalls,
    extraTokens: override.extraTokens,
  });
}

/**
 * Lote em escala: ativos, não arquivados, sem NCM ou sem descrição — até
 * AI_BATCH_SIZE. `?force=true` (admin) concede crédito extra no hard cap
 * (batchSize calls + estimativa de tokens) e audita quem forçou.
 */
aiEnrichmentRouter.post('/api/admin/ai/enrich-batch-catalog', admin, async (req: Request, res: Response, next: NextFunction) => {
  try {
    if (req.query.force === 'true') await forceCapOverride(req, 'ai_enrich_force_batch');
    res.status(202).json(await enqueueAiTestBatch());
  } catch (error) {
    if (error instanceof BatchInProgressError) {
      res.status(409).json({ error: 'batch_in_progress', message: error.message, jobs: error.jobs });
      return;
    }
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
    // Pendências de cadastro quebrado não são aprováveis: ficam na aba própria.
    const pending = await query<{ count: number }>(
      `SELECT count(*)::int AS count FROM ai_enrichment_suggestions s
       WHERE s.status = 'pending' AND NOT (s.product_id::text = ANY($1::text[]))`,
      [await brokenFormatProductIds()]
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
