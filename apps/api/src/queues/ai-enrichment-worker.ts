import { Queue, Worker } from 'bullmq';
import { Redis } from 'ioredis';
import { env } from '../config/env.js';
import { query } from '../db/pool.js';
import { logger } from '../lib/logger.js';
import { GeminiEnrichmentService } from '../services/gemini-enrichment.service.js';
import { recordDeadLetter } from './dead-letters.js';

export const AI_ENRICHMENT_QUEUE_NAME = 'ai-enrichment-queue';
/** Espaçamento entre produtos: protege o Gemini e a cota do Bling na aprovação. */
export const AI_ENRICHMENT_DELAY_MS = 2_000;

interface AiEnrichJob {
  productId: string;
}

let queue: Queue<AiEnrichJob> | null = null;
let worker: Worker<AiEnrichJob> | null = null;
let enqueueForTests: ((productId: string) => Promise<void>) | null = null;

function redisConnection(): Redis {
  return new Redis(env.REDIS_URL, { maxRetriesPerRequest: null });
}

function getAiQueue(): Queue<AiEnrichJob> {
  if (!queue) {
    queue = new Queue<AiEnrichJob>(AI_ENRICHMENT_QUEUE_NAME, { connection: redisConnection() });
  }
  return queue;
}

/** Testes substituem o BullMQ por um coletor — nenhum job real é criado. */
export function setAiEnrichmentEnqueueForTests(fn: ((productId: string) => Promise<void>) | null): void {
  enqueueForTests = fn;
}

async function enqueueProduct(productId: string): Promise<void> {
  if (enqueueForTests) {
    await enqueueForTests(productId);
    return;
  }
  await getAiQueue().add(
    'enrich',
    { productId },
    { jobId: `ai-enrich-${productId}`, removeOnComplete: 50, removeOnFail: 20, attempts: 3 }
  );
}

/**
 * Candidatos do lote: ativos, sem descrição OU sem NCM, e sem sugestão pendente.
 * Tudo local — a fila de IA não toca o ERP.
 */
export async function selectAiEnrichmentCandidates(limit: number): Promise<string[]> {
  const rows = await query<{ id: string }>(
    `SELECT mp.id::text AS id
     FROM master_products mp
     WHERE mp.catalog_status = 'active'
       AND mp.archived_at IS NULL
       AND trim(mp.erp_id) <> ''
       AND (mp.description IS NULL OR trim(mp.description) = '' OR mp.ncm IS NULL OR trim(mp.ncm) = '')
       AND mp.id NOT IN (
         SELECT product_id FROM ai_enrichment_suggestions WHERE status = 'pending'
       )
     ORDER BY mp.erp_id ASC
     LIMIT $1`,
    [Math.max(1, Math.floor(limit))]
  );
  return rows.rows.map((row) => row.id);
}

/** Enfileira até `AI_BATCH_SIZE` candidatos. Responde na hora; o Gemini roda no worker. */
export async function enqueueAiTestBatch(): Promise<{ accepted: true; queued: number }> {
  const productIds = await selectAiEnrichmentCandidates(env.AI_BATCH_SIZE);
  for (const productId of productIds) await enqueueProduct(productId);
  return { accepted: true, queued: productIds.length };
}

/**
 * Gera as sugestões de UM produto e grava em ai_enrichment_suggestions como 'pending'.
 * Não escreve no Bling nem no cadastro — a aprovação é decisão do operador.
 */
export async function processAiEnrichmentJob(
  productId: string,
  service: GeminiEnrichmentService = new GeminiEnrichmentService()
): Promise<{ suggested: boolean; suggestionId: string | null }> {
  const rows = await query<{
    id: string;
    name: string | null;
    description: string | null;
    brand: string | null;
    category: string | null;
    ncm: string | null;
  }>(
    `SELECT id::text AS id, name, description, brand, category, ncm
     FROM master_products
     WHERE id = $1 AND catalog_status = 'active' AND archived_at IS NULL
     LIMIT 1`,
    [productId]
  );
  const product = rows.rows[0];
  if (!product) return { suggested: false, suggestionId: null };

  const pending = await query<{ id: string }>(
    `SELECT id::text AS id FROM ai_enrichment_suggestions
     WHERE product_id = $1 AND status = 'pending' LIMIT 1`,
    [productId]
  );
  if (pending.rows[0]) return { suggested: false, suggestionId: pending.rows[0].id };

  const name = product.name ?? '';
  let suggestedNcm: string | null = null;
  let ncmJustification = '';
  let suggestedDescription: string | null = null;

  if (!product.ncm?.trim()) {
    const suggestion = await service.suggestNcm(name, product.description);
    suggestedNcm = suggestion.ncm;
    ncmJustification = suggestion.justification;
  }
  if (!product.description?.trim()) {
    suggestedDescription = await service.generateRichDescription(name, product.brand, product.category);
  }

  if (!suggestedNcm && !suggestedDescription?.trim()) return { suggested: false, suggestionId: null };

  const inserted = await query<{ id: string }>(
    `INSERT INTO ai_enrichment_suggestions (
       product_id, suggested_ncm, ncm_justification, suggested_description, model, status
     ) VALUES ($1, $2, $3, $4, $5, 'pending')
     RETURNING id::text AS id`,
    [productId, suggestedNcm, ncmJustification, suggestedDescription, env.GEMINI_MODEL]
  );
  return { suggested: true, suggestionId: inserted.rows[0]?.id ?? null };
}

/** Worker BullMQ: 1 job por produto, 1 por vez, no máximo 1 a cada 2 s. */
export function startAiEnrichmentWorker(): Worker<AiEnrichJob> {
  if (worker) return worker;
  worker = new Worker<AiEnrichJob>(
    AI_ENRICHMENT_QUEUE_NAME,
    async (job) => {
      const result = await processAiEnrichmentJob(job.data.productId);
      logger.info('ia sugestão processada', {
        jobId: job.id,
        productId: job.data.productId,
        suggested: result.suggested,
      });
    },
    {
      connection: redisConnection(),
      concurrency: 1,
      limiter: { max: 1, duration: AI_ENRICHMENT_DELAY_MS },
      lockDuration: 120_000,
    }
  );
  worker.on('failed', (job, error) => {
    logger.error('Sugestão de IA falhou', { jobId: job?.id, error: error.message });
    if ((job?.attemptsMade ?? 0) + 1 < (job?.opts.attempts ?? 1)) return;
    void recordDeadLetter({
      queue: AI_ENRICHMENT_QUEUE_NAME,
      payload: job?.data ?? {},
      error: error.message,
    }).catch((recordError: unknown) => {
      logger.error('Não foi possível gravar a carta morta da IA', {
        error: recordError instanceof Error ? recordError.message : String(recordError),
      });
    });
  });
  return worker;
}
