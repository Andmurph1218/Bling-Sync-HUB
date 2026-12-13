import { Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { env } from '../config/env.js';
import { query } from '../db/pool.js';
import { replayFailedPushJobById } from '../orchestrator/pipeline.js';

export const PUBLISH_DEAD_LETTER_QUEUE = 'publish-marketplace';

export interface DeadLetter {
  id: string;
  queue: string;
  payload: string;
  error: string;
  attempts: number;
  status: string;
  updated_at: string | Date;
}

const QUEUE_LABEL: Record<string, string> = {
  'publish-marketplace': 'Publicação',
  'enrichment-queue': 'Enriquecimento',
  'erp-sync-queue': 'Sync do ERP',
  'ai-enrichment-queue': 'Enriquecimento IA',
  push_jobs: 'Envio ao canal',
};

/** Filas BullMQ — as demais entradas de dead_letters são registros de banco. */
const BULLMQ_QUEUES = new Set(['publish-marketplace', 'enrichment-queue', 'erp-sync-queue', 'ai-enrichment-queue']);

export function deadLetterLabel(queue: string): string {
  return QUEUE_LABEL[queue] ?? queue;
}

export async function recordDeadLetter(input: { queue: string; payload: unknown; error: string }): Promise<void> {
  const payload = JSON.stringify(input.payload ?? {});
  const error = input.error.slice(0, 500);
  const existing = await query<{ id: string }>(
    `SELECT id FROM dead_letters WHERE queue = $1 AND payload = $2 AND status = 'open' LIMIT 1`,
    [input.queue, payload]
  );
  if (existing.rows[0]) {
    await query(
      `UPDATE dead_letters SET attempts = attempts + 1, error = $2, updated_at = now() WHERE id = $1`,
      [existing.rows[0].id, error]
    );
    return;
  }
  await query(
    `INSERT INTO dead_letters (queue, payload, error, attempts) VALUES ($1, $2, $3, 1)`,
    [input.queue, payload, error]
  );
}

export async function listOpenDeadLetters(): Promise<Array<DeadLetter & { label: string }>> {
  const rows = await query<DeadLetter>(
    `SELECT id, queue, payload, error, attempts, status, updated_at
     FROM dead_letters
     WHERE status = 'open'
     ORDER BY updated_at DESC
     LIMIT 50`
  );
  return rows.rows.map((row) => ({
    ...row,
    updated_at: row.updated_at instanceof Date ? row.updated_at.toISOString() : String(row.updated_at),
    label: deadLetterLabel(row.queue),
  }));
}

function payloadOf(raw: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

export async function replayDeadLetter(id: string): Promise<{ id: string; queue: string }> {
  const found = await query<DeadLetter>(
    `SELECT id, queue, payload, error, attempts, status, updated_at
     FROM dead_letters WHERE id = $1`,
    [id]
  );
  const letter = found.rows[0];
  if (!letter) throw new Error('Carta morta não encontrada.');
  if (letter.status !== 'open') throw new Error('Esta carta já foi reprocessada.');
  const payload = payloadOf(letter.payload);

  if (letter.queue === PUBLISH_DEAD_LETTER_QUEUE) {
    const publishQueueId = String(payload.publishQueueId ?? '');
    if (!publishQueueId) throw new Error('A carta de publicação não tem o item da fila.');
    await query(
      `UPDATE publish_queue SET status = 'pending', error_message = NULL, updated_at = now() WHERE id = $1`,
      [publishQueueId]
    );
    const { processPublishQueueItem } = await import('./publish-queue.js');
    await processPublishQueueItem(publishQueueId);
  } else if (letter.queue === 'enrichment-queue') {
    const { enqueueEnrichment } = await import('./enrichment-worker.js');
    await enqueueEnrichment();
  } else if (letter.queue === 'ai-enrichment-queue') {
    const { getAiQueue } = await import('./ai-enrichment-worker.js');
    const jobName = typeof payload.job === 'string' ? payload.job : 'enrich';
    const { job: _tag, ...data } = payload;
    await getAiQueue().add(jobName, data, { attempts: 3, backoff: { type: 'exponential', delay: 5000 } });
  } else if (letter.queue === 'erp-sync-queue') {
    const { enqueueErpSync } = await import('./erp-sync-worker.js');
    await enqueueErpSync();
  } else if (letter.queue === 'push_jobs') {
    const pushJobId = String(payload.pushJobId ?? '');
    if (!pushJobId) throw new Error('A carta de envio não tem o job.');
    await replayFailedPushJobById(pushJobId);
  } else {
    throw new Error('Esta fila ainda não tem reprocessamento.');
  }

  await query(`UPDATE dead_letters SET status = 'replayed', updated_at = now() WHERE id = $1`, [id]);
  return { id, queue: letter.queue };
}

/**
 * "Limpar Erros Desta Fila": fecha as cartas abertas da fila como 'dismissed'
 * e, se ela for BullMQ, remove os jobs falhos do Redis. Não reprocessa nada.
 */
export async function dismissQueueLetters(queue: string): Promise<{ dismissed: number; failedJobsRemoved: number }> {
  const updated = await query<{ id: string }>(
    `UPDATE dead_letters SET status = 'dismissed', updated_at = now()
     WHERE queue = $1 AND status = 'open' RETURNING id`,
    [queue]
  );
  let failedJobsRemoved = 0;
  if (BULLMQ_QUEUES.has(queue)) {
    const bull = new Queue(queue, { connection: new Redis(env.REDIS_URL, { maxRetriesPerRequest: null }) });
    try {
      const removed = await bull.clean(0, 5000, 'failed');
      failedJobsRemoved = removed.length;
    } finally {
      await bull.close();
    }
  }
  return { dismissed: updated.rows.length, failedJobsRemoved };
}

/** "Reprocessar Todos" de uma fila: replay em série, com erro por item. */
export async function replayQueueLetters(queue: string): Promise<{
  replayed: number;
  results: Array<{ id: string; ok: boolean; error?: string }>;
}> {
  const open = await query<{ id: string }>(
    `SELECT id FROM dead_letters WHERE queue = $1 AND status = 'open' ORDER BY updated_at LIMIT 100`,
    [queue]
  );
  const results: Array<{ id: string; ok: boolean; error?: string }> = [];
  for (const row of open.rows) {
    try {
      await replayDeadLetter(row.id);
      results.push({ id: row.id, ok: true });
    } catch (error) {
      results.push({ id: row.id, ok: false, error: error instanceof Error ? error.message : String(error) });
    }
  }
  return { replayed: results.filter((row) => row.ok).length, results };
}
