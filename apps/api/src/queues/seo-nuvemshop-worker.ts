import { Queue, Worker } from 'bullmq';
import { Redis } from 'ioredis';
import { env } from '../config/env.js';
import { loadConnectors } from '../connectors/load.js';
import { getMarketplaceConnector } from '../connectors/strategy/factory.js';
import { query, withTransaction } from '../db/pool.js';
import { logger } from '../lib/logger.js';

/**
 * Fila dedicada ao SEO da Nuvemshop (anúncios já publicados). Cada job faz até
 * 2 chamadas (GET + PUT) pela fila serializada `nuvemshopFetch`, que respeita
 * os headers de cota da Nuvemshop; 1 job/s fica dentro do balde de 2 req/s.
 * Não toca o Bling nem o Mercado Livre.
 */
export const SEO_NUVEMSHOP_QUEUE_NAME = 'seo-nuvemshop-queue';
export const SEO_NUVEMSHOP_TAB = 'seo_nuvemshop';
const WORKER_LIMITER = { max: 1, duration: 1_000 };
const ENQUEUE_CHUNK = 50;

interface SeoPushJob {
  batchId: string;
  suggestionId: string;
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

/** Um item: monta o SEO do HUB, lê/preenche só o vazio na Nuvemshop e fecha o item no lote. */
export async function processSeoPushItem(job: SeoPushJob): Promise<{ status: 'succeeded' | 'skipped' | 'failed'; detail: string }> {
  let status: 'succeeded' | 'skipped' | 'failed';
  let detail: string;
  try {
    const found = await query<{ name: string | null; meta_description: string | null; keywords: unknown; seo_slug: string | null; listing_id: string | null }>(
      `SELECT mp.name, mp.meta_description, mp.keywords, mp.seo_slug, l.listing_id
       FROM master_products mp
       JOIN ai_enrichment_suggestions s ON s.product_id = mp.id
       LEFT JOIN channel_listing_links l
         ON l.product_id = mp.id AND l.channel = 'nuvemshop' AND l.link_status = 'vinculado'
       WHERE s.id = $1
       ORDER BY l.listing_id
       LIMIT 1`,
      [job.suggestionId]
    );
    const row = found.rows[0];
    await loadConnectors();
    const connector = getMarketplaceConnector('nuvemshop');
    if (!row?.listing_id) {
      status = 'failed';
      detail = 'Produto sem vínculo ativo na Nuvemshop.';
    } else if (!connector.pushSeo) {
      status = 'failed';
      detail = 'O conector da Nuvemshop não envia SEO.';
    } else {
      const result = await connector.pushSeo(row.listing_id, row);
      status = result.status === 'sent' ? 'succeeded' : 'skipped';
      detail = result.reason ?? ([
        result.sent.length ? `enviados: ${result.sent.join(', ')}` : '',
        result.kept.length ? `mantidos (já preenchidos): ${result.kept.join(', ')}` : '',
      ].filter(Boolean).join(' · ') || 'nada a enviar');
    }
  } catch (error) {
    status = 'failed';
    detail = error instanceof Error ? error.message : String(error);
  }

  await withTransaction(async (client) => {
    const item = await client.query(
      `UPDATE ai_approval_batch_items
       SET status = $3, detail = $4, error = $5, processed_at = now()
       WHERE batch_id = $1 AND suggestion_id = $2 AND status = 'queued'
       RETURNING status`,
      [job.batchId, job.suggestionId, status, detail, status === 'failed' ? detail : null]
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
      [job.batchId, status === 'succeeded' ? 1 : 0, status === 'skipped' ? 1 : 0, status === 'failed' ? 1 : 0]
    );
  });
  return { status, detail };
}

async function addJobs(jobs: SeoPushJob[]): Promise<void> {
  for (let start = 0; start < jobs.length; start += ENQUEUE_CHUNK) {
    for (const job of jobs.slice(start, start + ENQUEUE_CHUNK)) {
      await getQueue().add('seo', job, {
        jobId: `seo-ns-${job.batchId}-${job.suggestionId}`,
        removeOnComplete: 50,
        removeOnFail: 50,
        attempts: 1,
      });
    }
  }
}

/**
 * Cria o lote e enfileira um job por produto. Produto já 'queued' em lote de
 * SEO em andamento não entra de novo (clique duplo não duplica).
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
       WHERE b.tab = $1 AND b.status = 'running' AND i.status = 'queued'
         AND i.suggestion_id::text = ANY($2::text[])`,
      [SEO_NUVEMSHOP_TAB, candidates.map((candidate) => candidate.suggestionId)]
    );
    lockedIds = new Set(locked.rows.map((row) => row.id));
  }
  const pending = candidates.filter((candidate) => !lockedIds.has(candidate.suggestionId));
  const requested = options.productIds?.length ?? candidates.length;

  const batch = await query<{ id: string }>(
    `INSERT INTO ai_approval_batches (tab, total, created_by) VALUES ($1, $2, $3) RETURNING id::text AS id`,
    [SEO_NUVEMSHOP_TAB, pending.length, createdBy]
  );
  const batchId = batch.rows[0].id;
  for (const candidate of pending) {
    await query(
      `INSERT INTO ai_approval_batch_items (batch_id, suggestion_id) VALUES ($1, $2) ON CONFLICT (batch_id, suggestion_id) DO NOTHING`,
      [batchId, candidate.suggestionId]
    );
  }
  if (pending.length === 0) {
    await query(`UPDATE ai_approval_batches SET status = 'done', finished_at = now() WHERE id = $1`, [batchId]);
    return { batchId, queued: 0, skipped: requested };
  }
  const jobs = pending.map((candidate) => ({ batchId, suggestionId: candidate.suggestionId }));
  if (process.env.VITEST === 'true') {
    for (const job of jobs) await processSeoPushItem(job);
  } else {
    await addJobs(jobs);
  }
  return { batchId, queued: pending.length, skipped: requested - pending.length };
}

/** Progresso do lote de SEO (o mais recente quando não se informa o id). */
export async function getSeoPushStatus(batchId?: string): Promise<{
  id: string; running: boolean; total: number; processed: number;
  sent: number; skipped: number; failed: number;
  items: Array<{ sku: string | null; status: string; detail: string | null }>;
} | null> {
  const batch = await query<{ id: string; status: string; total: number; processed: number; succeeded: number; skipped: number; failed: number }>(
    batchId
      ? `SELECT id::text AS id, status, total, processed, succeeded, skipped, failed FROM ai_approval_batches WHERE id = $1 AND tab = $2`
      : `SELECT id::text AS id, status, total, processed, succeeded, skipped, failed FROM ai_approval_batches WHERE tab = $1 ORDER BY created_at DESC LIMIT 1`,
    batchId ? [batchId, SEO_NUVEMSHOP_TAB] : [SEO_NUVEMSHOP_TAB]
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
    running: row.status === 'running',
    total: row.total,
    processed: row.processed,
    sent: row.succeeded,
    skipped: row.skipped,
    failed: row.failed,
    items: items.rows,
  };
}

export function startSeoNuvemshopWorker(): Worker<SeoPushJob> {
  if (worker) return worker;
  worker = new Worker<SeoPushJob>(
    SEO_NUVEMSHOP_QUEUE_NAME,
    async (job) => {
      const result = await processSeoPushItem(job.data);
      if (result.status === 'failed') {
        logger.warn('seo nuvemshop: item falhou', { jobId: job.id, detail: result.detail });
      }
    },
    { connection: redisConnection(), concurrency: 1, limiter: WORKER_LIMITER, lockDuration: 120_000 }
  );
  worker.on('failed', (job, error) => {
    logger.error('Job de SEO da Nuvemshop falhou', { jobId: job?.id, error: error.message });
  });
  // Restart no meio do lote: reenfileira o que ficou 'queued' (idempotente pelo jobId).
  void query<{ batch_id: string; suggestion_id: string }>(
    `SELECT i.batch_id::text AS batch_id, i.suggestion_id::text AS suggestion_id
     FROM ai_approval_batch_items i JOIN ai_approval_batches b ON b.id = i.batch_id
     WHERE b.tab = $1 AND b.status = 'running' AND i.status = 'queued'`,
    [SEO_NUVEMSHOP_TAB]
  )
    .then((rows) => addJobs(rows.rows.map((row) => ({ batchId: row.batch_id, suggestionId: row.suggestion_id }))))
    .catch((error: unknown) => {
      logger.error('Não foi possível reenfileirar o SEO da Nuvemshop', {
        error: error instanceof Error ? error.message : String(error),
      });
    });
  return worker;
}
