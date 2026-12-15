import { env } from '../config/env.js';
import { getRedis } from '../lib/redis.js';
import { logger } from '../lib/logger.js';
import { exclusiveWork } from '../lib/shared-work.js';
import { buildEnrichmentPrompt, parseEnrichmentResponse } from './gemini-product-enrichment.js';
import { tokenUsageOf, GeminiUsageMetadata } from './gemini-enrichment.service.js';
import { recordGeminiUsage, remainingGeminiCalls, reserveGeminiCalls, TokenUsage } from './gemini-usage.service.js';
import type { EnrichmentContext } from '../queues/ai-enrichment-worker.js';

/**
 * Batch API do Gemini (50% mais barata, assíncrona — até 24 h). Para lotes com
 * mais de AI_BATCH_API_MIN produtos: os pedidos (o mesmo prompt da chamada
 * síncrona) vão inline num batch job; o nome do job fica no Redis
 * (`gemini:batch:jobs`) e um polling de hora em hora grava as sugestões quando
 * o job termina. As chamadas são reservadas no hard cap no envio.
 */

export const BATCH_CHUNK = 500;
const POLL_INTERVAL_MS = 60 * 60 * 1000;
const FINAL_FAILED = new Set(['JOB_STATE_FAILED', 'JOB_STATE_CANCELLED', 'JOB_STATE_EXPIRED']);

export interface BatchResponse {
  text: string | null;
  usage?: TokenUsage;
  error?: string | null;
}

export interface GeminiBatchClient {
  create(prompts: string[], displayName: string): Promise<string>;
  get(name: string): Promise<{ state: string; responses: BatchResponse[] }>;
}

export interface StoredBatchJob {
  name: string;
  productIds: string[];
  createdAt: string;
}

export interface BatchJobStore {
  save(job: StoredBatchJob): Promise<void>;
  list(): Promise<StoredBatchJob[]>;
  remove(name: string): Promise<void>;
}

const STORE_KEY = 'gemini:batch:jobs';

interface HashRedis {
  hset(key: string, field: string, value: string): Promise<number>;
  hgetall(key: string): Promise<Record<string, string>>;
  hdel(key: string, field: string): Promise<number>;
}

function redisJobStore(): BatchJobStore {
  const client = getRedis() as Partial<HashRedis>;
  if (typeof client.hset !== 'function' || typeof client.hgetall !== 'function' || typeof client.hdel !== 'function') {
    throw new Error('Redis sem suporte a hash para os batch jobs do Gemini.');
  }
  const redis = client as HashRedis;
  return {
    save: async (job) => {
      await redis.hset(STORE_KEY, job.name, JSON.stringify(job));
    },
    list: async () => Object.values(await redis.hgetall(STORE_KEY)).map((raw) => JSON.parse(raw) as StoredBatchJob),
    remove: async (name) => {
      await redis.hdel(STORE_KEY, name);
    },
  };
}

export function createMemoryBatchJobStore(): BatchJobStore {
  const jobs = new Map<string, StoredBatchJob>();
  return {
    save: async (job) => {
      jobs.set(job.name, job);
    },
    list: async () => [...jobs.values()],
    remove: async (name) => {
      jobs.delete(name);
    },
  };
}

interface SdkBatches {
  batches: {
    create(params: { model: string; src: Array<{ contents: string; config?: { responseMimeType?: string } }>; config?: { displayName?: string } }): Promise<{ name?: string }>;
    get(params: { name: string }): Promise<{
      state?: string;
      dest?: { inlinedResponses?: Array<{ response?: { text?: string; candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>; usageMetadata?: GeminiUsageMetadata }; error?: { message?: string } }> };
    }>;
  };
}

/** Cliente real: SDK @google/genai (ESM, import dinâmico). */
export class SdkGeminiBatchClient implements GeminiBatchClient {
  private ai: SdkBatches | null = null;

  constructor(private readonly apiKey = env.GEMINI_API_KEY, private readonly model = env.GEMINI_MODEL) {}

  private async sdk(): Promise<SdkBatches> {
    if (!this.ai) {
      if (!this.apiKey.trim()) throw new Error('GEMINI_API_KEY não configurada.');
      const { GoogleGenAI } = await import('@google/genai');
      this.ai = new GoogleGenAI({ apiKey: this.apiKey }) as unknown as SdkBatches;
    }
    return this.ai;
  }

  async create(prompts: string[], displayName: string): Promise<string> {
    const job = await (await this.sdk()).batches.create({
      model: this.model,
      src: prompts.map((contents) => ({ contents, config: { responseMimeType: 'application/json' } })),
      config: { displayName },
    });
    if (!job.name) throw new Error('Batch API não devolveu o nome do job.');
    return job.name;
  }

  async get(name: string): Promise<{ state: string; responses: BatchResponse[] }> {
    const job = await (await this.sdk()).batches.get({ name });
    const responses = (job.dest?.inlinedResponses ?? []).map((item) => {
      const parts = item.response?.candidates?.[0]?.content?.parts ?? [];
      const text = item.response?.text ?? (parts.map((part) => part.text ?? '').join('') || null);
      return { text, usage: tokenUsageOf(item.response?.usageMetadata), error: item.error?.message ?? null };
    });
    return { state: job.state ?? 'JOB_STATE_UNSPECIFIED', responses };
  }
}

export interface BatchDeps {
  client?: GeminiBatchClient;
  store?: BatchJobStore;
  loadContext: (productId: string) => Promise<EnrichmentContext>;
  persist: (
    product: Extract<EnrichmentContext, { kind: 'ready' }>['product'],
    enrichment: ReturnType<typeof parseEnrichmentResponse>
  ) => Promise<{ suggested: boolean }>;
}

/**
 * Envia os produtos à Batch API em jobs de até 500. Respeita o hard cap:
 * só manda o que ainda cabe hoje e reserva essas chamadas antes do envio.
 */
export async function submitEnrichmentBatch(
  productIds: string[],
  deps: BatchDeps
): Promise<{ submitted: number; jobs: string[]; skipped: number }> {
  const client = deps.client ?? new SdkGeminiBatchClient();
  const store = deps.store ?? redisJobStore();
  const ready: Array<{ productId: string; prompt: string }> = [];
  for (const productId of productIds) {
    const context = await deps.loadContext(productId);
    if (context.kind === 'ready') ready.push({ productId, prompt: buildEnrichmentPrompt(context.input) });
  }
  const allowed = Math.min(ready.length, await remainingGeminiCalls());
  const jobs: string[] = [];
  for (let start = 0; start < allowed; start += BATCH_CHUNK) {
    const chunk = ready.slice(start, Math.min(start + BATCH_CHUNK, allowed));
    await reserveGeminiCalls(chunk.length);
    const name = await client.create(chunk.map((item) => item.prompt), `hub-enrich-${new Date().toISOString()}`);
    await store.save({ name, productIds: chunk.map((item) => item.productId), createdAt: new Date().toISOString() });
    jobs.push(name);
    logger.info('Gemini Batch API: lote enviado', { job: name, products: chunk.length });
  }
  if (allowed < ready.length) {
    logger.warn('Gemini Batch API: lote cortado pelo hard cap diário', { requested: ready.length, sent: allowed });
  }
  return { submitted: allowed, jobs, skipped: productIds.length - allowed };
}

/** Verifica os jobs pendentes; os concluídos viram sugestões e saem do Redis. */
export async function pollEnrichmentBatches(deps: BatchDeps): Promise<{ completed: number; suggestions: number; pending: number; failed: number }> {
  const client = deps.client ?? new SdkGeminiBatchClient();
  const store = deps.store ?? redisJobStore();
  const summary = { completed: 0, suggestions: 0, pending: 0, failed: 0 };
  for (const job of await store.list()) {
    const status = await client.get(job.name);
    if (status.state === 'JOB_STATE_SUCCEEDED') {
      for (const [index, response] of status.responses.entries()) {
        const productId = job.productIds[index];
        if (response.usage) await recordGeminiUsage(response.usage, { batch: true }).catch(() => undefined);
        if (!productId || !response.text) continue;
        const context = await deps.loadContext(productId);
        if (context.kind !== 'ready') continue;
        try {
          const result = await deps.persist(context.product, parseEnrichmentResponse(response.text, context.input));
          if (result.suggested) summary.suggestions += 1;
        } catch (error) {
          logger.warn('Gemini Batch API: resposta inválida para o produto', {
            productId,
            error: error instanceof Error ? error.message : String(error),
          });
        }
      }
      await store.remove(job.name);
      summary.completed += 1;
      logger.info('Gemini Batch API: lote concluído', { job: job.name, products: job.productIds.length, suggestions: summary.suggestions });
    } else if (FINAL_FAILED.has(status.state)) {
      await store.remove(job.name);
      // Não cobrado: devolve as chamadas reservadas no envio.
      await recordGeminiUsage({}, { calls: -job.productIds.length }).catch(() => undefined);
      summary.failed += 1;
      logger.error('Gemini Batch API: lote terminou sem resultado', { job: job.name, state: status.state });
    } else {
      summary.pending += 1;
    }
  }
  return summary;
}

let pollTimer: NodeJS.Timeout | null = null;

export function startGeminiBatchPoller(deps: BatchDeps): void {
  if (pollTimer) return;
  const run = (): void => {
    void exclusiveWork('gemini:batch:poll', () => pollEnrichmentBatches(deps)).catch((error: unknown) => {
      logger.error('Gemini Batch API: falha ao verificar lotes', { error: error instanceof Error ? error.message : String(error) });
    });
  };
  setTimeout(run, 2 * 60_000).unref?.();
  pollTimer = setInterval(run, POLL_INTERVAL_MS);
  pollTimer.unref?.();
}
