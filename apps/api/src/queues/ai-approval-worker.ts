import { Queue, Worker } from 'bullmq';
import { Redis } from 'ioredis';
import { env } from '../config/env.js';
import { query, withTransaction } from '../db/pool.js';
import { logger } from '../lib/logger.js';
import { approveSuggestion, resendDescription, resendShortDescription } from '../services/ai-approval.service.js';

export const AI_APPROVAL_QUEUE_NAME = 'ai-approval-queue';
/** 3 PATCHes/s no Bling — a mesma cota das leituras (bling:rate_limit). */
export const AI_APPROVAL_WORKER_LIMITER = { max: 3, duration: 1_000 };
export const AI_APPROVAL_WORKER_CONCURRENCY = 3;
/** Enfileira em blocos para não escrever milhares de jobs no Redis de uma vez. */
const ENQUEUE_CHUNK = 50;

/** Lote de reenvio de descrição (tab do lote = 'resend'). */
export const RESEND_TAB = 'resend';
/** Lote de reenvio da descrição curta (descricaoCurta). */
export const RESEND_SHORT_TAB = 'resend_short';

type ApprovalMode = 'approve' | 'resend' | 'short';

function modeForTab(tab: string | null): ApprovalMode {
  return tab === RESEND_TAB ? 'resend' : tab === RESEND_SHORT_TAB ? 'short' : 'approve';
}

interface AiApprovalJob {
  batchId: string;
  suggestionId: string;
  reviewerId: string | null;
  /** 'resend' = só descricaoComplementar; 'short' = só descricaoCurta (sugestão já aprovada). */
  mode?: ApprovalMode;
}

let queue: Queue<AiApprovalJob> | null = null;
let worker: Worker<AiApprovalJob> | null = null;

function redisConnection(): Redis {
  return new Redis(env.REDIS_URL, { maxRetriesPerRequest: null });
}

export function getAiApprovalQueue(): Queue<AiApprovalJob> {
  if (!queue) {
    queue = new Queue<AiApprovalJob>(AI_APPROVAL_QUEUE_NAME, { connection: redisConnection() });
  }
  return queue;
}

/**
 * Um item do lote: PATCH no Bling via approveSuggestion (que já usa o limitador
 * global de cota), depois marca o item e atualiza os contadores do lote
 * atomicamente. Sugestão não-pendente vira falha segura, nunca repete PATCH.
 */
export async function processApprovalItem(job: AiApprovalJob): Promise<{ ok: boolean; error: string | null }> {
  let error: string | null = null;
  let detail: string | null = null;
  let skipped = false;
  try {
    if (job.mode === 'resend') await resendDescription(job.suggestionId);
    else if (job.mode === 'short') {
      const outcome = await resendShortDescription(job.suggestionId);
      skipped = outcome.result === 'kept';
      detail = outcome.detail;
    } else await approveSuggestion(job.suggestionId, job.reviewerId);
  } catch (cause) {
    error = cause instanceof Error ? cause.message : String(cause);
  }
  const status = error ? 'failed' : skipped ? 'skipped' : 'succeeded';
  await withTransaction(async (client) => {
    const item = await client.query<{ status: string }>(
      `UPDATE ai_approval_batch_items
       SET status = $3, error = $4, detail = $5, processed_at = now()
       WHERE batch_id = $1 AND suggestion_id = $2 AND status = 'queued'
       RETURNING status`,
      [job.batchId, job.suggestionId, status, error, detail]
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
  return { ok: !error, error };
}

/**
 * Cria o lote em ai_approval_batches + items, enfileira um job por sugestão
 * pendente (jobId dedup por suggestion_id — clicar duas vezes não duplica)
 * e devolve na hora; os PATCHes saem no worker a 3 req/s.
 * Sugestões que já não estão 'pending' nem entram no lote — contam como skipped.
 */
export async function enqueueApprovalBatch(
  suggestionIds: string[],
  tab: string | null,
  reviewerId: string | null
): Promise<{ batchId: string; queued: number; skipped: number }> {
  let pending: string[] = [];
  if (suggestionIds.length > 0) {
    const rows = await query<{ id: string }>(
      `SELECT s.id::text AS id
       FROM ai_enrichment_suggestions s
       WHERE s.status = 'pending' AND s.id::text = ANY($1::text[])
       ORDER BY s.created_at`,
      [suggestionIds]
    );
    const locked = await query<{ id: string }>(
      `SELECT i.suggestion_id::text AS id
       FROM ai_approval_batch_items i
       JOIN ai_approval_batches b ON b.id = i.batch_id
       WHERE i.status = 'queued' AND b.status = 'running' AND i.suggestion_id::text = ANY($1::text[])`,
      [suggestionIds]
    );
    const lockedIds = new Set(locked.rows.map((row) => row.id));
    pending = rows.rows.map((row) => row.id).filter((id) => !lockedIds.has(id));
  }
  return createBatch(pending, suggestionIds.length - pending.length, tab, reviewerId, 'approve');
}

/**
 * Lote de reenvio: sugestões aprovadas marcadas 'needs_resend' com descrição.
 * `ids` restringe (teste em poucos produtos); sem ids, pega até `limit`.
 * Itens já 'queued' em lote 'running' não entram de novo.
 */
export async function enqueueResendBatch(
  options: { ids?: string[]; limit?: number },
  reviewerId: string | null
): Promise<{ batchId: string; queued: number; skipped: number }> {
  return enqueueApprovedBatch(
    `s.bling_sync_status = 'needs_resend'
       AND s.suggested_description IS NOT NULL AND trim(s.suggested_description) <> ''`,
    RESEND_TAB,
    'resend',
    options,
    reviewerId
  );
}

/**
 * Lote de reenvio da descrição curta: sugestões aprovadas com descrição rica e
 * curta ainda não tratada (`bling_short_sync_status` vazio). Cada item lê o
 * produto antes e só grava `descricaoCurta` quando o Bling não tem nenhuma.
 */
export async function enqueueShortResendBatch(
  options: { ids?: string[]; limit?: number },
  reviewerId: string | null
): Promise<{ batchId: string; queued: number; skipped: number }> {
  return enqueueApprovedBatch(
    `s.bling_short_sync_status IS NULL
       AND s.suggested_description IS NOT NULL AND trim(s.suggested_description) <> ''`,
    RESEND_SHORT_TAB,
    'short',
    options,
    reviewerId
  );
}

async function enqueueApprovedBatch(
  where: string,
  tab: string,
  mode: ApprovalMode,
  options: { ids?: string[]; limit?: number },
  reviewerId: string | null
): Promise<{ batchId: string; queued: number; skipped: number }> {
  const params: unknown[] = [];
  let filter = '';
  if (options.ids?.length) {
    params.push(options.ids);
    filter = `AND s.id::text = ANY($${params.length}::text[])`;
  }
  params.push(Math.max(1, Math.min(20_000, Math.floor(options.limit ?? 20_000))));
  const rows = await query<{ id: string }>(
    `SELECT s.id::text AS id
     FROM ai_enrichment_suggestions s
     WHERE s.status = 'approved' AND ${where}
       ${filter}
     ORDER BY s.reviewed_at
     LIMIT $${params.length}`,
    params
  );
  const candidates = rows.rows.map((row) => row.id);
  let lockedIds = new Set<string>();
  if (candidates.length > 0) {
    const locked = await query<{ id: string }>(
      `SELECT i.suggestion_id::text AS id
       FROM ai_approval_batch_items i
       JOIN ai_approval_batches b ON b.id = i.batch_id
       WHERE i.status = 'queued' AND b.status = 'running' AND i.suggestion_id::text = ANY($1::text[])`,
      [candidates]
    );
    lockedIds = new Set(locked.rows.map((row) => row.id));
  }
  const pending = candidates.filter((id) => !lockedIds.has(id));
  const requested = options.ids?.length ?? candidates.length;
  return createBatch(pending, requested - pending.length, tab, reviewerId, mode);
}

async function createBatch(
  pending: string[],
  skipped: number,
  tab: string | null,
  reviewerId: string | null,
  mode: ApprovalMode
): Promise<{ batchId: string; queued: number; skipped: number }> {
  const batch = await query<{ id: string }>(
    `INSERT INTO ai_approval_batches (tab, total, created_by)
     VALUES ($1, $2, $3) RETURNING id::text AS id`,
    [tab, pending.length, reviewerId]
  );
  const batchId = batch.rows[0].id;

  for (const suggestionId of pending) {
    await query(
      `INSERT INTO ai_approval_batch_items (batch_id, suggestion_id) VALUES ($1, $2)
       ON CONFLICT (batch_id, suggestion_id) DO NOTHING`,
      [batchId, suggestionId]
    );
  }

  if (pending.length === 0) {
    await query(`UPDATE ai_approval_batches SET status = 'done', finished_at = now() WHERE id = $1`, [batchId]);
    return { batchId, queued: 0, skipped };
  }

  if (process.env.VITEST === 'true') {
    for (const suggestionId of pending) {
      await processApprovalItem({ batchId, suggestionId, reviewerId, mode });
    }
    return { batchId, queued: pending.length, skipped };
  }

  await addApprovalJobs(pending.map((suggestionId) => ({ batchId, suggestionId, reviewerId, mode })));
  return { batchId, queued: pending.length, skipped };
}

/**
 * O jobId inclui o lote: um id só por sugestão colidia com jobs concluídos de
 * lotes anteriores (o BullMQ ignora `add` de id existente) e o item ficava
 * 'queued' para sempre. A deduplicação entre lotes é a do banco (itens 'queued'
 * em lote 'running' não entram de novo).
 */
async function addApprovalJobs(jobs: AiApprovalJob[]): Promise<void> {
  for (let start = 0; start < jobs.length; start += ENQUEUE_CHUNK) {
    for (const job of jobs.slice(start, start + ENQUEUE_CHUNK)) {
      await getAiApprovalQueue().add('approve', job, {
        jobId: `ai-approve-${job.batchId}-${job.suggestionId}`,
        removeOnComplete: 50,
        removeOnFail: 50,
        attempts: 1,
      });
    }
  }
}

/**
 * Ao subir o worker: reenfileira itens ainda 'queued' de lotes 'running'
 * (restart no meio do lote ou job perdido). Idempotente pelo jobId do lote.
 * Lotes históricos do push de SEO (removido; tabs seo_nuvemshop/seo_rollback)
 * ficam de fora para nunca serem tratados como aprovação.
 */
export async function requeueOrphanApprovalItems(): Promise<number> {
  const rows = await query<{ batch_id: string; suggestion_id: string; created_by: string | null; tab: string | null }>(
    `SELECT i.batch_id::text AS batch_id, i.suggestion_id::text AS suggestion_id, b.created_by::text AS created_by, b.tab
     FROM ai_approval_batch_items i
     JOIN ai_approval_batches b ON b.id = i.batch_id
     WHERE i.status = 'queued' AND b.status = 'running'
       AND COALESCE(b.tab, '') NOT IN ('seo_nuvemshop', 'seo_rollback')`
  );
  await addApprovalJobs(rows.rows.map((row) => ({
    batchId: row.batch_id,
    suggestionId: row.suggestion_id,
    reviewerId: row.created_by,
    mode: modeForTab(row.tab),
  })));
  return rows.rows.length;
}

/** Status do lote para o polling da UI; inclui as últimas falhas com SKU. */
export async function getApprovalBatchStatus(batchId?: string): Promise<{
  id: string; running: boolean; total: number; processed: number;
  succeeded: number; skipped: number; failed: number;
  errors: Array<{ suggestionId: string; sku: string | null; error: string }>;
} | null> {
  const batch = await query<{
    id: string; status: string; total: number; processed: number; succeeded: number; skipped: number; failed: number;
  }>(
    batchId
      ? `SELECT id::text AS id, status, total, processed, succeeded, skipped, failed
         FROM ai_approval_batches WHERE id = $1`
      : `SELECT id::text AS id, status, total, processed, succeeded, skipped, failed
         FROM ai_approval_batches WHERE COALESCE(tab, '') NOT IN ('seo_nuvemshop', 'seo_rollback') ORDER BY created_at DESC LIMIT 1`,
    batchId ? [batchId] : []
  );
  const row = batch.rows[0];
  if (!row) return null;
  const errors = await query<{ suggestion_id: string; sku: string | null; error: string }>(
    `SELECT i.suggestion_id::text AS suggestion_id, mp.erp_sku AS sku, i.error
     FROM ai_approval_batch_items i
     JOIN ai_enrichment_suggestions s ON s.id = i.suggestion_id
     JOIN master_products mp ON mp.id = s.product_id
     WHERE i.batch_id = $1 AND i.status = 'failed'
     ORDER BY i.processed_at DESC NULLS LAST
     LIMIT 50`,
    [row.id]
  );
  return {
    id: row.id,
    running: row.status === 'running',
    total: row.total,
    processed: row.processed,
    succeeded: row.succeeded,
    skipped: row.skipped,
    failed: row.failed,
    errors: errors.rows.map((item) => ({ suggestionId: item.suggestion_id, sku: item.sku, error: item.error })),
  };
}

export function startAiApprovalWorker(): Worker<AiApprovalJob> {
  if (worker) return worker;
  worker = new Worker<AiApprovalJob>(
    AI_APPROVAL_QUEUE_NAME,
    async (job) => {
      try {
        const result = await processApprovalItem(job.data);
        if (!result.ok) {
          logger.warn('ia aprovação em lote falhou no item', {
            jobId: job.id,
            suggestionId: job.data.suggestionId,
            error: result.error,
          });
        }
      } catch (error) {
        // Falha de infraestrutura (ex: DB fora): fecha o item como 'failed' para
        // o lote não ficar travado em 'running' e o operador ver o motivo.
        const message = error instanceof Error ? error.message : String(error);
        await withTransaction(async (client) => {
          const item = await client.query(
            `UPDATE ai_approval_batch_items
             SET status = 'failed', error = $3, processed_at = now()
             WHERE batch_id = $1 AND suggestion_id = $2 AND status = 'queued'
             RETURNING suggestion_id`,
            [job.data.batchId, job.data.suggestionId, message]
          );
          if (item.rows[0]) {
            await client.query(
              `UPDATE ai_approval_batches
               SET processed = processed + 1, failed = failed + 1,
                   status = CASE WHEN processed + 1 >= total THEN 'done' ELSE status END,
                   finished_at = CASE WHEN processed + 1 >= total THEN now() ELSE finished_at END
               WHERE id = $1`,
              [job.data.batchId]
            );
          }
        }).catch(() => undefined);
        throw error;
      }
    },
    {
      connection: redisConnection(),
      concurrency: AI_APPROVAL_WORKER_CONCURRENCY,
      limiter: AI_APPROVAL_WORKER_LIMITER,
      lockDuration: 120_000,
    }
  );
  worker.on('failed', (job, error) => {
    logger.error('Job de aprovação de IA falhou', { jobId: job?.id, error: error.message });
  });
  void requeueOrphanApprovalItems()
    .then((count) => {
      if (count > 0) logger.info('ia aprovação: itens órfãos reenfileirados', { count });
    })
    .catch((error: unknown) => {
      logger.error('Não foi possível reenfileirar itens de aprovação', {
        error: error instanceof Error ? error.message : String(error),
      });
    });
  return worker;
}
