import { Queue, Worker } from 'bullmq';
import { Redis } from 'ioredis';
import { env } from '../config/env.js';
import { loadConnectors } from '../connectors/load.js';
import { getMarketplaceConnector } from '../connectors/strategy/factory.js';
import type { HubSeoInput, SeoFieldChange, SeoPushResult } from '../connectors/strategy/types.js';
import { query, withTransaction } from '../db/pool.js';
import { logger } from '../lib/logger.js';

/**
 * Fila dedicada ao SEO da Nuvemshop (anúncios já publicados), modo seguro:
 * substitui só SEO do modelo automático, preenche vazio, preserva edição manual
 * e nunca altera handle. Backup em seo_overwrite_log antes de cada PUT.
 * Entra na fila em blocos de 100; pausar para de alimentar (os já enfileirados
 * terminam). Cada job faz até 2 chamadas pela fila serializada da Nuvemshop.
 * Não toca o Bling nem o Mercado Livre.
 */
export const SEO_NUVEMSHOP_QUEUE_NAME = 'seo-nuvemshop-queue';
export const SEO_NUVEMSHOP_TAB = 'seo_nuvemshop';
export const SEO_ROLLBACK_TAB = 'seo_rollback';
export const SEO_CHUNK = 100;
const WORKER_LIMITER = { max: 1, duration: 1_000 };

type SeoJobMode = 'push' | 'rollback';

interface SeoPushJob {
  batchId: string;
  suggestionId: string;
  mode: SeoJobMode;
}

let queue: Queue<SeoPushJob> | null = null;
let worker: Worker<SeoPushJob> | null = null;

function redisConnection(): Redis {
  return new Redis(env.REDIS_URL, { maxRetriesPerRequest: null });
}

function getQueue(): Queue<SeoPushJob> {
  if (!queue) queue = new Queue<SeoPushJob>(SEO_NUVEMSHOP_QUEUE_NAME, { connection: redisConnection() });
  return queue;
}

interface Candidate {
  suggestionId: string;
  productId: string;
}

/**
 * Produtos com sugestão de SEO aprovada e vínculo ativo na Nuvemshop. Uma linha
 * por produto (a sugestão de SEO aprovada mais recente identifica o item).
 */
async function selectSeoCandidates(options: { productIds?: string[]; limit?: number }): Promise<Candidate[]> {
  const params: unknown[] = [];
  let filter = '';
  if (options.productIds?.length) {
    params.push(options.productIds);
    filter = `AND mp.id::text = ANY($${params.length}::text[])`;
  }
  const rows = await query<{ suggestion_id: string; product_id: string }>(
    `SELECT s.id::text AS suggestion_id, mp.id::text AS product_id
     FROM master_products mp
     JOIN ai_enrichment_suggestions s ON s.product_id = mp.id
     JOIN channel_listing_links l
       ON l.product_id = mp.id AND l.channel = 'nuvemshop' AND l.link_status = 'vinculado'
     WHERE s.status = 'approved'
       AND (s.suggested_tags IS NOT NULL OR s.suggested_meta_description IS NOT NULL OR s.suggested_slug IS NOT NULL)
       ${filter}
     ORDER BY s.reviewed_at DESC NULLS LAST`,
    params
  );
  const seen = new Set<string>();
  const picked: Candidate[] = [];
  for (const row of rows.rows) {
    if (seen.has(row.product_id)) continue;
    seen.add(row.product_id);
    picked.push({ suggestionId: row.suggestion_id, productId: row.product_id });
  }
  const limit = Math.max(1, Math.min(50_000, Math.floor(options.limit ?? (picked.length || 1))));
  return picked.slice(0, limit);
}

interface ProductSeoRow extends HubSeoInput {
  product_id: string;
  erp_sku: string | null;
  listing_id: string | null;
}

async function loadProductSeo(suggestionId: string): Promise<ProductSeoRow | null> {
  const found = await query<ProductSeoRow>(
    `SELECT mp.id::text AS product_id, mp.erp_sku, mp.name, mp.meta_description, mp.keywords, mp.seo_slug, l.listing_id
     FROM master_products mp
     JOIN ai_enrichment_suggestions s ON s.product_id = mp.id
     LEFT JOIN channel_listing_links l
       ON l.product_id = mp.id AND l.channel = 'nuvemshop' AND l.link_status = 'vinculado'
     WHERE s.id = $1
     ORDER BY l.listing_id
     LIMIT 1`,
    [suggestionId]
  );
  return found.rows[0] ?? null;
}

async function nuvemshopConnector() {
  await loadConnectors();
  return getMarketplaceConnector('nuvemshop');
}

function describe(result: SeoPushResult): string {
  const label = { overwrite: 'modelo substituído', fill: 'vazio preenchido', preserve: 'edição manual preservada', skip: 'nada a fazer' }[result.classification];
  return [
    label,
    result.sent.length ? `enviados: ${result.sent.join(', ')}` : '',
    result.kept.length ? `mantidos: ${result.kept.join(', ')}` : '',
    result.reason ?? '',
  ].filter(Boolean).join(' · ');
}

async function runPush(job: SeoPushJob): Promise<{ status: 'succeeded' | 'skipped' | 'failed'; detail: string }> {
  const row = await loadProductSeo(job.suggestionId);
  if (!row?.listing_id) return { status: 'failed', detail: 'Produto sem vínculo ativo na Nuvemshop.' };
  const connector = await nuvemshopConnector();
  if (!connector.pushSeo) return { status: 'failed', detail: 'O conector da Nuvemshop não envia SEO.' };
  const listingId = row.listing_id;
  const result = await connector.pushSeo(listingId, row, {
    onBeforeWrite: async (changes) => {
      for (const change of changes) {
        await query(
          `INSERT INTO seo_overwrite_log (batch_id, suggestion_id, product_id, listing_id, channel, field, previous_value, new_value)
           VALUES ($1, $2, $3, $4, 'nuvemshop', $5, $6::jsonb, $7::jsonb)`,
          [job.batchId, job.suggestionId, row.product_id, listingId, change.field, JSON.stringify(change.previous ?? null), JSON.stringify(change.next)]
        );
      }
    },
  });
  return { status: result.status === 'sent' ? 'succeeded' : 'skipped', detail: describe(result) };
}

async function runRollback(job: SeoPushJob): Promise<{ status: 'succeeded' | 'skipped' | 'failed'; detail: string }> {
  const source = await query<{ source_batch_id: string | null }>(
    `SELECT source_batch_id::text AS source_batch_id FROM ai_approval_batches WHERE id = $1`,
    [job.batchId]
  );
  const sourceId = source.rows[0]?.source_batch_id;
  if (!sourceId) return { status: 'failed', detail: 'Lote de rollback sem lote de origem.' };
  const logRows = await query<{ id: string; listing_id: string; field: SeoFieldChange['field']; previous_value: unknown; new_value: unknown }>(
    `SELECT id::text AS id, listing_id, field, previous_value, new_value
     FROM seo_overwrite_log
     WHERE batch_id::text = $1 AND suggestion_id::text = $2 AND rolled_back_at IS NULL`,
    [sourceId, job.suggestionId]
  );
  if (logRows.rows.length === 0) return { status: 'skipped', detail: 'Nada a restaurar.' };
  const connector = await nuvemshopConnector();
  if (!connector.restoreSeo) return { status: 'failed', detail: 'O conector da Nuvemshop não restaura SEO.' };
  // jsonb já vem decodificado pelo driver (tags é uma string JSON, título/descrição são objetos).
  const changes = logRows.rows.map((row) => ({ field: row.field, previous: row.previous_value, next: row.new_value }));
  const result = await connector.restoreSeo(logRows.rows[0].listing_id, changes);
  for (const row of logRows.rows) {
    const restored = result.restored.includes(row.field);
    await query(
      `UPDATE seo_overwrite_log SET rolled_back_at = CASE WHEN $2 THEN now() ELSE rolled_back_at END, rollback_note = $3 WHERE id::text = $1`,
      [row.id, restored, restored ? 'restaurado' : 'conflito: editado depois do envio, não restaurado']
    );
  }
  return {
    status: result.restored.length > 0 ? 'succeeded' : 'skipped',
    detail: [
      result.restored.length ? `restaurados: ${result.restored.join(', ')}` : '',
      result.conflicts.length ? `não restaurados (editados depois): ${result.conflicts.join(', ')}` : '',
    ].filter(Boolean).join(' · ') || 'nada a restaurar',
  };
}

/** Um item: executa, fecha o item no lote e alimenta o próximo bloco. */
export async function processSeoItem(job: SeoPushJob): Promise<{ status: 'succeeded' | 'skipped' | 'failed'; detail: string }> {
  let outcome: { status: 'succeeded' | 'skipped' | 'failed'; detail: string };
  try {
    outcome = job.mode === 'rollback' ? await runRollback(job) : await runPush(job);
  } catch (error) {
    outcome = { status: 'failed', detail: error instanceof Error ? error.message : String(error) };
  }
  await withTransaction(async (client) => {
    const item = await client.query(
      `UPDATE ai_approval_batch_items
       SET status = $3, detail = $4, error = $5, processed_at = now()
       WHERE batch_id = $1 AND suggestion_id = $2 AND status = 'queued'
       RETURNING status`,
      [job.batchId, job.suggestionId, outcome.status, outcome.detail, outcome.status === 'failed' ? outcome.detail : null]
    );
    if (!item.rows[0]) return; // já processado — idempotente
    await client.query(
      `UPDATE ai_approval_batches
       SET processed = processed + 1,
           succeeded = succeeded + $2,
           skipped = skipped + $3,
           failed = failed + $4,
           status = CASE WHEN processed + 1 >= total THEN 'done' ELSE status END,
           finished_at = CASE WHEN processed + 1 >= total THEN now() ELSE finished_at END
       WHERE id = $1`,
      [job.batchId, outcome.status === 'succeeded' ? 1 : 0, outcome.status === 'skipped' ? 1 : 0, outcome.status === 'failed' ? 1 : 0]
    );
  });
  await feedSeoBatch(job.batchId);
  return outcome;
}

async function addJobs(jobs: SeoPushJob[]): Promise<void> {
  for (const job of jobs) {
    await getQueue().add('seo', job, {
      jobId: `seo-ns-${job.batchId}-${job.suggestionId}`,
      removeOnComplete: 50,
      removeOnFail: 50,
      attempts: 1,
    });
  }
}

/**
 * Alimenta a fila em blocos de 100: só quando o bloco anterior terminou e o
 * lote está 'running'. Lote pausado não recebe bloco novo.
 */
export async function feedSeoBatch(batchId: string): Promise<number> {
  const batch = await query<{ status: string; tab: string }>(
    `SELECT status, tab FROM ai_approval_batches WHERE id = $1`,
    [batchId]
  );
  const row = batch.rows[0];
  if (!row || row.status !== 'running') return 0;
  const inflight = await query<{ c: number }>(
    `SELECT count(*)::int AS c FROM ai_approval_batch_items
     WHERE batch_id = $1 AND status = 'queued' AND enqueued_at IS NOT NULL`,
    [batchId]
  );
  if ((inflight.rows[0]?.c ?? 0) > 0) return 0;
  const next = await query<{ suggestion_id: string }>(
    `SELECT suggestion_id::text AS suggestion_id FROM ai_approval_batch_items
     WHERE batch_id = $1 AND status = 'queued' AND enqueued_at IS NULL
     ORDER BY suggestion_id
     LIMIT ${SEO_CHUNK}`,
    [batchId]
  );
  if (next.rows.length === 0) return 0;
  const mode: SeoJobMode = row.tab === SEO_ROLLBACK_TAB ? 'rollback' : 'push';
  for (const item of next.rows) {
    await query(
      `UPDATE ai_approval_batch_items SET enqueued_at = now() WHERE batch_id = $1 AND suggestion_id = $2`,
      [batchId, item.suggestion_id]
    );
  }
  const jobs = next.rows.map((item) => ({ batchId, suggestionId: item.suggestion_id, mode }));
  if (process.env.VITEST === 'true') {
    for (const job of jobs) await processSeoItem(job);
  } else {
    await addJobs(jobs);
  }
  return jobs.length;
}

async function createBatch(
  tab: string,
  suggestionIds: string[],
  createdBy: string | null,
  sourceBatchId: string | null = null
): Promise<string> {
  const batch = await query<{ id: string }>(
    `INSERT INTO ai_approval_batches (tab, total, created_by, source_batch_id) VALUES ($1, $2, $3, $4) RETURNING id::text AS id`,
    [tab, suggestionIds.length, createdBy, sourceBatchId]
  );
  const batchId = batch.rows[0].id;
  for (const suggestionId of suggestionIds) {
    await query(
      `INSERT INTO ai_approval_batch_items (batch_id, suggestion_id) VALUES ($1, $2) ON CONFLICT (batch_id, suggestion_id) DO NOTHING`,
      [batchId, suggestionId]
    );
  }
  if (suggestionIds.length === 0) {
    await query(`UPDATE ai_approval_batches SET status = 'done', finished_at = now() WHERE id = $1`, [batchId]);
  }
  return batchId;
}

/**
 * Lote de envio em modo seguro. Produto já em lote de SEO ativo (rodando ou
 * pausado) não entra de novo.
 */
export async function enqueueSeoPushBatch(
  options: { productIds?: string[]; limit?: number },
  createdBy: string | null
): Promise<{ batchId: string; queued: number; skipped: number }> {
  const candidates = await selectSeoCandidates(options);
  let lockedIds = new Set<string>();
  if (candidates.length > 0) {
    const locked = await query<{ id: string }>(
      `SELECT i.suggestion_id::text AS id
       FROM ai_approval_batch_items i
       JOIN ai_approval_batches b ON b.id = i.batch_id
       WHERE b.tab = $1 AND b.status IN ('running', 'paused') AND i.status = 'queued'
         AND i.suggestion_id::text = ANY($2::text[])`,
      [SEO_NUVEMSHOP_TAB, candidates.map((candidate) => candidate.suggestionId)]
    );
    lockedIds = new Set(locked.rows.map((row) => row.id));
  }
  const pending = candidates.filter((candidate) => !lockedIds.has(candidate.suggestionId)).map((candidate) => candidate.suggestionId);
  const requested = options.productIds?.length ?? candidates.length;
  const batchId = await createBatch(SEO_NUVEMSHOP_TAB, pending, createdBy);
  await feedSeoBatch(batchId);
  return { batchId, queued: pending.length, skipped: requested - pending.length };
}

/** Pausa: para de alimentar a fila; os jobs já enfileirados (≤ 100) terminam. */
export async function pauseSeoBatch(batchId: string): Promise<boolean> {
  const updated = await query(
    `UPDATE ai_approval_batches SET status = 'paused' WHERE id = $1 AND status = 'running' AND tab IN ($2, $3) RETURNING id`,
    [batchId, SEO_NUVEMSHOP_TAB, SEO_ROLLBACK_TAB]
  );
  return Boolean(updated.rows[0]);
}

export async function resumeSeoBatch(batchId: string): Promise<boolean> {
  const updated = await query(
    `UPDATE ai_approval_batches SET status = 'running' WHERE id = $1 AND status = 'paused' AND tab IN ($2, $3) RETURNING id`,
    [batchId, SEO_NUVEMSHOP_TAB, SEO_ROLLBACK_TAB]
  );
  if (!updated.rows[0]) return false;
  await feedSeoBatch(batchId);
  return true;
}

/**
 * Rollback de um lote de envio: um item por produto com valores gravados no log
 * e ainda não restaurados. Só devolve o valor anterior onde a Nuvemshop ainda
 * tem o valor que o HUB gravou.
 */
export async function startSeoRollback(sourceBatchId: string, createdBy: string | null): Promise<{ batchId: string; queued: number } | null> {
  const source = await query<{ id: string }>(
    `SELECT id::text AS id FROM ai_approval_batches WHERE id = $1 AND tab = $2`,
    [sourceBatchId, SEO_NUVEMSHOP_TAB]
  );
  if (!source.rows[0]) return null;
  const rows = await query<{ suggestion_id: string }>(
    `SELECT DISTINCT suggestion_id::text AS suggestion_id FROM seo_overwrite_log WHERE batch_id::text = $1 AND rolled_back_at IS NULL`,
    [sourceBatchId]
  );
  const ids = rows.rows.map((row) => row.suggestion_id);
  const batchId = await createBatch(SEO_ROLLBACK_TAB, ids, createdBy, sourceBatchId);
  await feedSeoBatch(batchId);
  return { batchId, queued: ids.length };
}

/** Progresso do lote de SEO (envio ou rollback); o mais recente quando não se informa o id. */
export async function getSeoPushStatus(batchId?: string): Promise<{
  id: string; kind: 'push' | 'rollback'; status: string; running: boolean; paused: boolean;
  total: number; processed: number; sent: number; skipped: number; failed: number;
  items: Array<{ sku: string | null; status: string; detail: string | null }>;
} | null> {
  const batch = await query<{ id: string; tab: string; status: string; total: number; processed: number; succeeded: number; skipped: number; failed: number }>(
    batchId
      ? `SELECT id::text AS id, tab, status, total, processed, succeeded, skipped, failed FROM ai_approval_batches WHERE id = $1 AND tab IN ($2, $3)`
      : `SELECT id::text AS id, tab, status, total, processed, succeeded, skipped, failed FROM ai_approval_batches WHERE tab IN ($1, $2) ORDER BY created_at DESC LIMIT 1`,
    batchId ? [batchId, SEO_NUVEMSHOP_TAB, SEO_ROLLBACK_TAB] : [SEO_NUVEMSHOP_TAB, SEO_ROLLBACK_TAB]
  );
  const row = batch.rows[0];
  if (!row) return null;
  const items = await query<{ sku: string | null; status: string; detail: string | null }>(
    `SELECT mp.erp_sku AS sku, i.status, i.detail
     FROM master_products mp
     JOIN ai_enrichment_suggestions s ON s.product_id = mp.id
     JOIN ai_approval_batch_items i ON i.suggestion_id = s.id
     WHERE i.batch_id = $1 AND i.status <> 'queued'
     ORDER BY (i.status = 'failed') DESC, i.processed_at DESC NULLS LAST
     LIMIT 50`,
    [row.id]
  );
  return {
    id: row.id,
    kind: row.tab === SEO_ROLLBACK_TAB ? 'rollback' : 'push',
    status: row.status,
    running: row.status === 'running',
    paused: row.status === 'paused',
    total: row.total,
    processed: row.processed,
    sent: row.succeeded,
    skipped: row.skipped,
    failed: row.failed,
    items: items.rows,
  };
}

export interface SeoPreviewSample {
  sku: string | null;
  current: SeoPushResult['current'];
  will_be: SeoPushResult['current'];
  classification: string;
}

/**
 * Preview (dry-run): lê até `limit` anúncios na Nuvemshop (gasta 1 GET de cota
 * da Nuvemshop por anúncio, nenhum do Bling) e classifica sem gravar nada.
 */
export async function previewSeoPush(limit: number): Promise<{
  total: number; will_overwrite: number; will_preserve: number; will_fill: number; will_skip: number; errors: number;
  sample: SeoPreviewSample[];
}> {
  const candidates = await selectSeoCandidates({ limit: Math.max(1, Math.min(200, Math.floor(limit))) });
  const connector = await nuvemshopConnector();
  const counts = { will_overwrite: 0, will_preserve: 0, will_fill: 0, will_skip: 0, errors: 0 };
  const samples: Record<string, SeoPreviewSample[]> = {};
  for (const candidate of candidates) {
    const row = await loadProductSeo(candidate.suggestionId);
    if (!row?.listing_id || !connector.pushSeo) {
      counts.errors += 1;
      continue;
    }
    try {
      const result = await connector.pushSeo(row.listing_id, row, { dryRun: true });
      const key = `will_${result.classification}` as keyof typeof counts;
      counts[key] += 1;
      const bucket = (samples[result.classification] ??= []);
      if (bucket.length < 5) {
        bucket.push({
          sku: row.erp_sku,
          current: result.current,
          will_be: { ...result.current, ...result.planned },
          classification: result.classification,
        });
      }
    } catch (error) {
      counts.errors += 1;
      logger.warn('seo preview: leitura falhou', { listingId: row.listing_id, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return { total: candidates.length, ...counts, sample: Object.values(samples).flat() };
}

export function startSeoNuvemshopWorker(): Worker<SeoPushJob> {
  if (worker) return worker;
  worker = new Worker<SeoPushJob>(
    SEO_NUVEMSHOP_QUEUE_NAME,
    async (job) => {
      const result = await processSeoItem({ ...job.data, mode: job.data.mode ?? 'push' });
      if (result.status === 'failed') logger.warn('seo nuvemshop: item falhou', { jobId: job.id, detail: result.detail });
    },
    { connection: redisConnection(), concurrency: 1, limiter: WORKER_LIMITER, lockDuration: 120_000 }
  );
  worker.on('failed', (job, error) => {
    logger.error('Job de SEO da Nuvemshop falhou', { jobId: job?.id, error: error.message });
  });
  // Restart no meio do lote: reenfileira o bloco em andamento (idempotente pelo jobId) e retoma a alimentação.
  void (async () => {
    const inflight = await query<{ batch_id: string; suggestion_id: string; tab: string }>(
      `SELECT i.batch_id::text AS batch_id, i.suggestion_id::text AS suggestion_id, b.tab
       FROM ai_approval_batch_items i JOIN ai_approval_batches b ON b.id = i.batch_id
       WHERE b.tab IN ($1, $2) AND b.status IN ('running', 'paused') AND i.status = 'queued' AND i.enqueued_at IS NOT NULL`,
      [SEO_NUVEMSHOP_TAB, SEO_ROLLBACK_TAB]
    );
    await addJobs(inflight.rows.map((row) => ({
      batchId: row.batch_id,
      suggestionId: row.suggestion_id,
      mode: row.tab === SEO_ROLLBACK_TAB ? 'rollback' : 'push',
    })));
    const running = await query<{ id: string }>(
      `SELECT id::text AS id FROM ai_approval_batches WHERE tab IN ($1, $2) AND status = 'running'`,
      [SEO_NUVEMSHOP_TAB, SEO_ROLLBACK_TAB]
    );
    for (const batch of running.rows) await feedSeoBatch(batch.id);
  })().catch((error: unknown) => {
    logger.error('Não foi possível retomar o SEO da Nuvemshop', { error: error instanceof Error ? error.message : String(error) });
  });
  return worker;
}
