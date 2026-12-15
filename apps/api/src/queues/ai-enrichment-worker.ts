import { Queue, Worker } from 'bullmq';
import { Redis } from 'ioredis';
import { env } from '../config/env.js';
import { query } from '../db/pool.js';
import { logger } from '../lib/logger.js';
import { processFragileJob, selectFragileCandidates } from '../services/fragile-catalog.service.js';
import {
  GEMINI_CREDIT_EXHAUSTED_MESSAGE,
  GeminiEnrichmentService,
  isGeminiCreditExhausted,
} from '../services/gemini-enrichment.service.js';
import { deriveShortDescription } from '../services/short-description.js';
import { recordDeadLetter } from './dead-letters.js';

export const AI_ENRICHMENT_QUEUE_NAME = 'ai-enrichment-queue';
/** Espaçamento entre produtos: protege o Gemini e a cota do Bling na aprovação. */
export const AI_ENRICHMENT_DELAY_MS = 2_000;
/** Lote massivo: 5 jobs/s no worker (cada job pode fazer até ~4 chamadas ao Gemini). */
export const AI_ENRICHMENT_WORKER_CONCURRENCY = 5;
export const AI_ENRICHMENT_WORKER_LIMITER = { max: 5, duration: 1_000 };
/** Enfileira em blocos para não escrever milhares de jobs no Redis de uma vez. */
export const AI_ENRICHMENT_ENQUEUE_CHUNK = 100;

/** 'enrich' usa productId; 'dedup' usa alertId; 'fragile' usa productId. */
interface AiEnrichJob {
  productId?: string;
  alertId?: string;
}

let queue: Queue<AiEnrichJob> | null = null;
let worker: Worker<AiEnrichJob> | null = null;
let enqueueForTests: ((productId: string) => Promise<void>) | null = null;

function redisConnection(): Redis {
  return new Redis(env.REDIS_URL, { maxRetriesPerRequest: null });
}

export function getAiQueue(): Queue<AiEnrichJob> {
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
 * Prioridade: 1) vendendo (estoque e preço > 0), 2) categoria mapeada, 3) sem imagem.
 * Tudo local — a fila de IA não toca o ERP.
 */
export async function selectAiEnrichmentCandidates(limit: number): Promise<string[]> {
  const rows = await query<{ id: string }>(
    `SELECT mp.id::text AS id
     FROM master_products mp
     LEFT JOIN (
       SELECT master_product_id,
              bool_or(variant_status = 'active' AND COALESCE(price, 0) > 0 AND COALESCE(stock, 0) > 0) AS selling
       FROM product_variants GROUP BY master_product_id
     ) sv ON sv.master_product_id = mp.id
     LEFT JOIN (
       SELECT master_product_id, count(*) AS imgs
       FROM product_images GROUP BY master_product_id
     ) im ON im.master_product_id = mp.id
     WHERE mp.catalog_status = 'active'
       AND mp.archived_at IS NULL
       AND trim(mp.erp_id) <> ''
       AND (mp.description IS NULL OR trim(mp.description) = '' OR mp.ncm IS NULL OR trim(mp.ncm) = '')
       AND mp.id NOT IN (
         SELECT product_id FROM ai_enrichment_suggestions WHERE status = 'pending'
       )
     ORDER BY
       COALESCE(sv.selling, false) DESC,
       (mp.hub_category_id IS NOT NULL) DESC,
       (COALESCE(im.imgs, 0) = 0) DESC,
       mp.erp_id ASC
     LIMIT $1`,
    [Math.max(1, Math.floor(limit))]
  );
  return rows.rows.map((row) => row.id);
}

/** Enfileira em blocos de 100 — protege o Redis/BullMQ de rajadas de milhares de jobs. */
async function enqueueInChunks(productIds: string[]): Promise<void> {
  for (let start = 0; start < productIds.length; start += AI_ENRICHMENT_ENQUEUE_CHUNK) {
    const chunk = productIds.slice(start, start + AI_ENRICHMENT_ENQUEUE_CHUNK);
    for (const productId of chunk) await enqueueProduct(productId);
    logger.info('ia lote enfileirado em bloco', {
      enqueued: Math.min(start + chunk.length, productIds.length),
      total: productIds.length,
    });
  }
}

/** Enfileira até `AI_BATCH_SIZE` candidatos. Responde na hora; o Gemini roda no worker. */
export async function enqueueAiTestBatch(): Promise<{ accepted: true; queued: number }> {
  const productIds = await selectAiEnrichmentCandidates(env.AI_BATCH_SIZE);
  await enqueueInChunks(productIds);
  return { accepted: true, queued: productIds.length };
}

// ---------------------------------------------------------------------------
// Saneamento: deduplicação por IA (1 alerta canônico por par) e frágeis.
// ---------------------------------------------------------------------------

async function enqueueJob(name: string, data: AiEnrichJob, jobId: string): Promise<void> {
  if (enqueueForTests && data.productId && name === 'enrich') {
    await enqueueForTests(data.productId);
    return;
  }
  await getAiQueue().add(name, data, {
    jobId, removeOnComplete: 50, removeOnFail: 20, attempts: 3,
  });
}

/**
 * Um alerta 'open' por par espelhado: o canônico é o do produto com menor erp_id
 * (o outro alerta do par tem external_id apontando de volta). Só erp_sku/erp_ean
 * viram par A×B — 'marketplace' é conflito de anúncio, não duplicata de cadastro.
 */
export async function selectDedupPairs(limit = 200): Promise<Array<{ alertId: string; productId: string; otherErpId: string }>> {
  const rows = await query<{ alert_id: string; product_id: string; external_id: string }>(
    `SELECT a.id::text AS alert_id, a.product_id::text AS product_id, a.external_id
     FROM duplicate_alerts a
     JOIN master_products mp ON mp.id = a.product_id
     WHERE a.status = 'open'
       AND a.conflict_type IN ('erp_sku', 'erp_ean')
       AND a.ai_verdict IS NULL
       AND mp.archived_at IS NULL
       AND mp.erp_id < a.external_id
     ORDER BY a.created_at
     LIMIT $1`,
    [limit]
  );
  return rows.rows.map((row) => ({ alertId: row.alert_id, productId: row.product_id, otherErpId: row.external_id }));
}

/** Enfileira os pares de duplicidade pendentes para veredito do Gemini. */
export async function enqueueDedupScan(): Promise<{ accepted: true; queued: number }> {
  const pairs = await selectDedupPairs();
  for (const pair of pairs) {
    await enqueueJob('dedup', { alertId: pair.alertId }, `ai-dedup-${pair.alertId}`);
  }
  return { accepted: true, queued: pairs.length };
}

/**
 * Roda detectDuplicate no par do alerta e grava ai_verdict nele e no espelho
 * (alerta do outro produto que aponta de volta). Nada é arquivado aqui.
 */
export async function processDedupJob(
  alertId: string,
  service: GeminiEnrichmentService = new GeminiEnrichmentService()
): Promise<{ verdict: 'same_product' | 'different' | null }> {
  const alert = await query<{
    id: string; product_id: string; external_id: string; status: string;
  }>(
    `SELECT a.id::text AS id, a.product_id::text AS product_id, a.external_id, a.status
     FROM duplicate_alerts a
     JOIN master_products mp ON mp.id = a.product_id
     WHERE a.id = $1 AND a.status = 'open' AND a.conflict_type IN ('erp_sku','erp_ean')
       AND mp.archived_at IS NULL`,
    [alertId]
  );
  const row = alert.rows[0];
  if (!row) return { verdict: null };

  const sides = await query<{ id: string; name: string | null; erp_sku: string | null; brand: string | null }>(
    `SELECT id::text AS id, name, erp_sku, brand FROM master_products
     WHERE id = $1 OR erp_id = $2 ORDER BY (id = $1) DESC LIMIT 2`,
    [row.product_id, row.external_id]
  );
  const productA = sides.rows.find((side) => side.id === row.product_id);
  const productB = sides.rows.find((side) => side.id !== row.product_id);
  if (!productA || !productB) return { verdict: null };

  const verdict = await service.detectDuplicate(
    { name: productA.name, sku: productA.erp_sku, brand: productA.brand },
    { name: productB.name, sku: productB.erp_sku, brand: productB.brand }
  );
  const aiVerdict = verdict.duplicate ? 'same_product' : 'different';

  // Grava no alerta canônico e no espelho (o outro produto aponta de volta pelo erp_id de A).
  await query(
    `UPDATE duplicate_alerts SET ai_verdict = $2, ai_justification = $3
     WHERE status = 'open' AND conflict_type IN ('erp_sku','erp_ean')
       AND ((product_id = $1 AND external_id = $4)
            OR (product_id = (SELECT id FROM master_products WHERE erp_id = $4 LIMIT 1)
                AND external_id = (SELECT erp_id FROM master_products WHERE id = $1 LIMIT 1)))`,
    [row.product_id, aiVerdict, verdict.justification, row.external_id]
  );
  return { verdict: aiVerdict };
}

/** Enfileira os candidatos frágeis do pré-filtro SQL para veredito do Gemini. */
export async function enqueueFragileScan(): Promise<{ accepted: true; queued: number }> {
  const candidates = await selectFragileCandidates(500);
  for (const candidate of candidates) {
    await enqueueJob('fragile', { productId: candidate.productId }, `ai-fragile-${candidate.productId}`);
  }
  return { accepted: true, queued: candidates.length };
}

/** Produtos que a IA marcou como 'useful' no saneamento — vale enriquecer, não arquivar. */
export async function selectUsefulProducts(limit = 500): Promise<string[]> {
  const rows = await query<{ id: string }>(
    `SELECT c.product_id::text AS id
     FROM catalog_fragile_candidates c
     JOIN master_products mp ON mp.id = c.product_id
     WHERE c.ai_verdict = 'useful' AND c.status = 'pending'
       AND mp.archived_at IS NULL AND mp.catalog_status = 'active'
     ORDER BY c.product_id
     LIMIT $1`,
    [limit]
  );
  return rows.rows.map((row) => row.id);
}

/** Enfileira os 'useful' do saneamento como jobs 'enrich' (só sugestão, nada vai ao Bling). */
export async function enqueueUsefulBatch(): Promise<{ accepted: true; queued: number }> {
  const productIds = await selectUsefulProducts(env.AI_BATCH_SIZE);
  for (const productId of productIds) await enqueueProduct(productId);
  return { accepted: true, queued: productIds.length };
}

export const AUTO_ENRICH_SCHEDULER_ID = 'auto-enrich-daily';
// Default '0 3,12 * * *' (03:00 e 12:00) — configurável via AUTO_ENRICH_CRON.

/**
 * Agenda diária silenciosa (AUTO_ENRICH_DAILY=true): todo dia às 03:00 um job
 * 'auto-enrich' enfileira até AI_BATCH_SIZE produtos sem NCM/descrição.
 * Nada vai ao Bling — as sugestões esperam a aprovação do operador.
 */
export async function startAutoEnrichScheduler(): Promise<void> {
  if (!env.AUTO_ENRICH_DAILY) return;
  // Trocar AUTO_ENRICH_CRON cria um repeatable novo e deixa o antigo vivo no Redis
  // (foi assim que "0 3 * * *" seguiu ao lado de "0 3,12 * * *"). Só o cron atual fica.
  for (const job of await getAiQueue().getRepeatableJobs()) {
    if (job.name === 'auto-enrich' && job.pattern !== env.AUTO_ENRICH_CRON) {
      await getAiQueue().removeRepeatableByKey(job.key);
      logger.info('Agendamento antigo de enriquecimento removido', { cron: job.pattern });
    }
  }
  await getAiQueue().add(
    'auto-enrich',
    {},
    { jobId: AUTO_ENRICH_SCHEDULER_ID, repeat: { pattern: env.AUTO_ENRICH_CRON } }
  );
  logger.info('Enriquecimento diário agendado', { cron: env.AUTO_ENRICH_CRON, batch: env.AI_BATCH_SIZE });
}

const CREDIT_LOG_INTERVAL_MS = 60_000;
let lastCreditLogAt = 0;
let creditFailuresSinceLog = 0;

/**
 * Log claro do 402 (crédito do Gemini esgotado), no máximo 1 por minuto com a
 * contagem de produtos afetados no intervalo — em vez de milhares de linhas
 * genéricas "ia etapa falhou".
 */
export function reportGeminiCreditExhausted(productId: string, step: string, now = Date.now()): boolean {
  creditFailuresSinceLog += 1;
  if (now - lastCreditLogAt < CREDIT_LOG_INTERVAL_MS) return false;
  logger.error(GEMINI_CREDIT_EXHAUSTED_MESSAGE, {
    productsAffected: creditFailuresSinceLog,
    lastProductId: productId,
    step,
    model: env.GEMINI_MODEL,
  });
  lastCreditLogAt = now;
  creditFailuresSinceLog = 0;
  return true;
}

export function resetGeminiCreditLogForTests(): void {
  lastCreditLogAt = 0;
  creditFailuresSinceLog = 0;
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
    short_description: string | null;
    brand: string | null;
    category: string | null;
    ncm: string | null;
    erp_sku: string | null;
    keywords: string[] | null;
    meta_description: string | null;
    seo_slug: string | null;
  }>(
    `SELECT mp.id::text AS id, mp.name, mp.description, mp.short_description, mp.brand, mp.category, mp.ncm,
            mp.erp_sku, mp.keywords, mp.meta_description, mp.seo_slug
     FROM master_products mp
     WHERE mp.id = $1 AND mp.catalog_status = 'active' AND mp.archived_at IS NULL
     LIMIT 1`,
    [productId]
  );
  const productRow = rows.rows[0];
  if (!productRow) return { suggested: false, suggestionId: null };

  const variant = await query<{
    weight: number | null;
    width: number | null;
    height: number | null;
    depth: number | null;
    ean: string | null;
  }>(
    `SELECT net_weight AS weight, width, height, depth, ean
     FROM product_variants
     WHERE master_product_id = $1 AND variant_status <> 'discontinued'
     ORDER BY is_default DESC, erp_sku ASC
     LIMIT 1`,
    [productId]
  );
  const product = { ...productRow, ...(variant.rows[0] ?? { weight: null, width: null, height: null, depth: null, ean: null }) };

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

  // Cada etapa é isolada: uma falha no Gemini não pode derrubar as outras.
  // Crédito esgotado (402) é diferente: as próximas etapas falhariam igual, então o job para de chamar.
  let creditExhausted = false;
  const tryStep = async <T>(step: string, fn: () => Promise<T>): Promise<T | null> => {
    if (creditExhausted) return null;
    try {
      return await fn();
    } catch (error) {
      if (isGeminiCreditExhausted(error)) {
        creditExhausted = true;
        reportGeminiCreditExhausted(productId, step);
        return null;
      }
      logger.warn('ia etapa falhou; seguindo para as demais', {
        productId,
        step,
        error: error instanceof Error ? error.message : String(error),
      });
      return null;
    }
  };

  if (!product.ncm?.trim()) {
    const suggestion = await tryStep('ncm', () => service.suggestNcm(name, product.description));
    suggestedNcm = suggestion?.ncm ?? null;
    ncmJustification = suggestion?.justification ?? '';
  }
  if (!product.description?.trim()) {
    suggestedDescription = await tryStep('description', () =>
      service.generateRichDescription(name, product.brand, product.category)
    );
  }

  // Descrição curta (descricaoCurta, texto puro): só quando o cadastro não tem
  // nenhuma — nunca substitui a curta existente. É o recorte de abertura da
  // descrição rica (sugerida agora ou já existente), sem outra chamada à IA.
  const suggestedShortDescription = product.short_description?.trim()
    ? null
    : deriveShortDescription(suggestedDescription ?? product.description, name);

  // SEO: só gera quando tags, meta description e slug estiverem todos vazios.
  let seo: { tags: string[]; metaDescription: string | null; slug: string | null } | null = null;
  const hasSeo =
    (product.keywords?.length ?? 0) > 0 &&
    (product.meta_description?.trim().length ?? 0) >= 30 &&
    (product.seo_slug?.trim().length ?? 0) >= 5;
  if (!hasSeo) {
    seo = await tryStep('seo', () =>
      service.generateSeoMetadata(name, product.brand, product.description, product.category)
    );
  }

  // Nome padronizado — sempre avalia; a IA devolve o próprio nome quando já está bom.
  const nameSuggestion = await tryStep('name', () =>
    service.standardizeProductName(name, product.brand, product.erp_sku)
  );
  const suggestedName =
    nameSuggestion?.suggestedName && nameSuggestion.suggestedName !== name
      ? nameSuggestion.suggestedName
      : null;

  // Atributos técnicos: só chama se algo estiver faltando.
  let attributes: Awaited<ReturnType<GeminiEnrichmentService['suggestMissingAttributes']>> | null = null;
  const missingWeight = !product.weight || product.weight <= 0;
  const missingDims =
    !product.width || product.width <= 0 || !product.height || product.height <= 0 || !product.depth || product.depth <= 0;
  const missingBrand = !product.brand?.trim();
  const missingEan = !product.ean?.trim();
  if (missingWeight || missingDims || missingBrand || missingEan) {
    attributes = await tryStep('attributes', () =>
      // A variante guarda kg/cm (como o Bling); a IA trabalha em g/mm.
      service.suggestMissingAttributes(name, {
        weight: product.weight ? Math.round(Number(product.weight) * 1000) : product.weight,
        dimensions:
          !missingDims && product.width && product.height && product.depth
            ? `${Math.round(Number(product.width) * 10)}x${Math.round(Number(product.height) * 10)}x${Math.round(Number(product.depth) * 10)}`
            : null,
        brand: product.brand,
        ean: product.ean,
      })
    );
  }

  const hasContent =
    suggestedNcm ||
    suggestedDescription?.trim() ||
    suggestedShortDescription ||
    suggestedName ||
    (seo && (seo.tags.length > 0 || seo.metaDescription || seo.slug)) ||
    (attributes && (attributes.weight || attributes.dimensions || attributes.brand || attributes.ean));
  if (!hasContent) return { suggested: false, suggestionId: null };

  const inserted = await query<{ id: string }>(
    `INSERT INTO ai_enrichment_suggestions (
       product_id, suggested_ncm, ncm_justification, suggested_description,
       suggested_name, name_justification,
       suggested_tags, suggested_meta_description, suggested_slug,
       suggested_weight, suggested_dimensions, suggested_brand, suggested_ean,
       attributes_justification, model, suggested_short_description, status
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,'pending')
     RETURNING id::text AS id`,
    [
      productId,
      suggestedNcm,
      ncmJustification,
      suggestedDescription,
      suggestedName,
      suggestedName ? nameSuggestion?.justification ?? null : null,
      seo && seo.tags.length > 0 ? JSON.stringify(seo.tags) : null,
      seo?.metaDescription ?? null,
      seo?.slug ?? null,
      attributes?.weight ?? null,
      attributes?.dimensions ?? null,
      attributes?.brand ?? null,
      attributes?.ean ?? null,
      attributes?.justification ?? null,
      env.GEMINI_MODEL,
      suggestedShortDescription,
    ]
  );
  return { suggested: true, suggestionId: inserted.rows[0]?.id ?? null };
}

/** Worker BullMQ: 1 job por produto, 1 por vez, no máximo 1 a cada 2 s. */
export function startAiEnrichmentWorker(): Worker<AiEnrichJob> {
  if (worker) return worker;
  worker = new Worker<AiEnrichJob>(
    AI_ENRICHMENT_QUEUE_NAME,
    async (job) => {
      if (job.name === 'auto-enrich') {
        const result = await enqueueAiTestBatch();
        logger.info('ia enriquecimento diário disparado', { jobId: job.id, queued: result.queued });
        return;
      }
      if (job.name === 'dedup' && job.data.alertId) {
        const result = await processDedupJob(job.data.alertId);
        logger.info('ia dedup processado', { jobId: job.id, alertId: job.data.alertId, verdict: result.verdict });
        return;
      }
      if (job.name === 'fragile' && job.data.productId) {
        const result = await processFragileJob(job.data.productId);
        logger.info('ia frágil processado', { jobId: job.id, productId: job.data.productId, verdict: result.verdict });
        return;
      }
      if (job.data.productId) {
        const result = await processAiEnrichmentJob(job.data.productId);
        logger.info('ia sugestão processada', {
          jobId: job.id,
          productId: job.data.productId,
          suggested: result.suggested,
        });
      }
    },
    {
      connection: redisConnection(),
      concurrency: AI_ENRICHMENT_WORKER_CONCURRENCY,
      limiter: AI_ENRICHMENT_WORKER_LIMITER,
      lockDuration: 120_000,
    }
  );
  worker.on('failed', (job, error) => {
    logger.error('Sugestão de IA falhou', { jobId: job?.id, error: error.message });
    if ((job?.attemptsMade ?? 0) + 1 < (job?.opts.attempts ?? 1)) return;
    void recordDeadLetter({
      queue: AI_ENRICHMENT_QUEUE_NAME,
      payload: { job: job?.name ?? 'enrich', ...(job?.data ?? {}) },
      error: error.message,
    }).catch((recordError: unknown) => {
      logger.error('Não foi possível gravar a carta morta da IA', {
        error: recordError instanceof Error ? recordError.message : String(recordError),
      });
    });
  });
  return worker;
}
