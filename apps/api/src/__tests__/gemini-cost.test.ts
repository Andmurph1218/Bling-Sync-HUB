import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { env } from '../config/env.js';
import { logger } from '../lib/logger.js';
import { GeminiEnrichmentService, GoogleGenAITextClient } from '../services/gemini-enrichment.service.js';
import {
  createMemoryUsageStore,
  estimateCostBrl,
  GeminiDailyCapError,
  getUsage,
  nextPacificMidnight,
  pacificDay,
  recordGeminiUsage,
  reserveGeminiCalls,
  setGeminiUsageStoreForTests,
  usageAlerts,
} from '../services/gemini-usage.service.js';
import {
  createMemoryBatchJobStore,
  GeminiBatchClient,
  pollEnrichmentBatches,
  submitEnrichmentBatch,
} from '../services/gemini-batch.service.js';
import { EnrichmentInput, parseEnrichmentResponse } from '../services/gemini-product-enrichment.js';
import type { EnrichmentContext } from '../queues/ai-enrichment-worker.js';

const mutableEnv = env as unknown as Record<string, number>;
const saved = { calls: env.AI_DAILY_CALL_LIMIT, tokens: env.AI_DAILY_TOKEN_LIMIT };

function input(name: string): EnrichmentInput {
  return {
    name, sku: null, brand: null, category: null, description: null,
    fields: ['ncm', 'name'],
    known: { weightGrams: null, dimensionsMm: null, brand: null, ean: null },
  };
}

describe('hard cap diário do Gemini', () => {
  beforeEach(() => {
    setGeminiUsageStoreForTests(createMemoryUsageStore());
    mutableEnv.AI_DAILY_CALL_LIMIT = 3;
    mutableEnv.AI_DAILY_TOKEN_LIMIT = 10_000;
  });
  afterEach(() => {
    setGeminiUsageStoreForTests(null);
    mutableEnv.AI_DAILY_CALL_LIMIT = saved.calls;
    mutableEnv.AI_DAILY_TOKEN_LIMIT = saved.tokens;
  });

  it('dia e meia-noite do Pacífico (a cota do Google vira lá)', () => {
    // 2026-12-15 07:00 UTC = 2026-12-14 23:00 PST.
    const now = new Date('2026-12-15T07:00:00Z');
    expect(pacificDay(now)).toBe('2026-12-14');
    expect(nextPacificMidnight(now).toISOString()).toBe('2026-12-15T08:00:00.000Z');
    // Horário de verão (PDT, UTC-7).
    expect(nextPacificMidnight(new Date('2026-07-01T12:00:00Z')).toISOString()).toBe('2026-07-02T07:00:00.000Z');
  });

  it('cliente real: reserva antes, registra tokens depois e, no limite, para SEM chamar o Gemini', async () => {
    const client = new GoogleGenAITextClient('chave-teste', 'gemini-teste');
    const sdkCalls: string[] = [];
    client.setInstanceForTests({
      models: {
        generateContent: async ({ contents }) => {
          sdkCalls.push(contents);
          return { text: '{"ncm":"85362000"}', usageMetadata: { promptTokenCount: 800, candidatesTokenCount: 150, cachedContentTokenCount: 600, totalTokenCount: 950 } };
        },
      },
    });
    const service = new GeminiEnrichmentService(client);
    for (let i = 0; i < 3; i += 1) await service.enrichProduct(input(`Produto ${i}`));
    expect(sdkCalls).toHaveLength(3);
    const usage = await getUsage();
    expect(usage).toMatchObject({ calls: 3, tokens: 2850, input: 2400, output: 450, cached: 1800 });

    const errorSpy = vi.spyOn(logger, 'error');
    try {
      const blocked = service.enrichProduct(input('Produto 4'));
      await expect(blocked).rejects.toBeInstanceOf(GeminiDailyCapError);
      await expect(service.enrichProduct(input('Produto 5'))).rejects.toThrow(
        'Gemini hard cap atingido: 3 chamadas, 2850 tokens. Pipeline pausado até amanhã.'
      );
      expect(sdkCalls).toHaveLength(3);
      // Reserva devolvida: o contador não passa do limite. Log claro uma vez só.
      expect((await getUsage()).calls).toBe(3);
      expect(errorSpy.mock.calls.filter(([message]) => String(message).startsWith('Gemini hard cap atingido'))).toHaveLength(1);
    } finally {
      errorSpy.mockRestore();
    }
  });

  it('limite de tokens também pausa; GeminiDailyCapError traz a retomada à meia-noite PST', async () => {
    await recordGeminiUsage({ prompt: 9_000, output: 1_000 });
    const error = await reserveGeminiCalls(1).catch((cause: unknown) => cause);
    expect(error).toBeInstanceOf(GeminiDailyCapError);
    expect((error as GeminiDailyCapError).resumeAt.getTime()).toBe(nextPacificMidnight().getTime());
  });

  it('custo: Batch API pela metade; alerta de 80% e de custo anômalo (> 2x a média de 7 dias)', async () => {
    const full = estimateCostBrl({ calls: 1, tokens: 2_000_000, input: 1_000_000, output: 1_000_000, cached: 0, batchInput: 0, batchOutput: 0 });
    const batch = estimateCostBrl({ calls: 1, tokens: 2_000_000, input: 0, output: 0, cached: 0, batchInput: 1_000_000, batchOutput: 1_000_000 });
    expect(batch).toBeCloseTo(full / 2, 2);

    const warn = vi.spyOn(logger, 'warn');
    try {
      const today = new Date();
      const yesterday = new Date(today.getTime() - 24 * 60 * 60 * 1000);
      await recordGeminiUsage({ prompt: 100_000, output: 10_000 }, { now: yesterday });
      await reserveGeminiCalls(3);
      await recordGeminiUsage({ prompt: 2_000_000, output: 500_000 });
      const alerts = await usageAlerts();
      expect(alerts.near).toBe(true);
      expect(alerts.anomaly).toBe(true);
      const messages = warn.mock.calls.map(([message]) => String(message));
      expect(messages).toContain('Gemini em 80% do hard cap diário');
      expect(messages).toContain('Custo do Gemini anômalo: mais de 2x a média dos últimos 7 dias');
    } finally {
      warn.mockRestore();
    }
  });
});

describe('Batch API do Gemini', () => {
  beforeEach(() => {
    setGeminiUsageStoreForTests(createMemoryUsageStore());
    mutableEnv.AI_DAILY_CALL_LIMIT = 2;
    mutableEnv.AI_DAILY_TOKEN_LIMIT = 1_000_000;
  });
  afterEach(() => {
    setGeminiUsageStoreForTests(null);
    mutableEnv.AI_DAILY_CALL_LIMIT = saved.calls;
    mutableEnv.AI_DAILY_TOKEN_LIMIT = saved.tokens;
  });

  it('envia só o que cabe no hard cap, guarda o job e grava as sugestões quando conclui', async () => {
    const created: string[][] = [];
    let state = 'JOB_STATE_RUNNING';
    const client: GeminiBatchClient = {
      create: async (prompts) => {
        created.push(prompts);
        return 'batches/abc';
      },
      get: async () => ({
        state,
        responses: [
          { text: '{"ncm":"85362000","suggestedName":"Nome A padronizado"}', usage: { prompt: 500, output: 100 } },
          { text: 'não é json', usage: { prompt: 500, output: 10 } },
        ],
      }),
    };
    const store = createMemoryBatchJobStore();
    const contexts = new Map<string, EnrichmentContext>(
      ['p1', 'p2', 'p3'].map((id) => [id, {
        kind: 'ready',
        product: { id, name: `Nome ${id}` } as Extract<EnrichmentContext, { kind: 'ready' }>['product'],
        input: input(`Nome ${id}`),
      }])
    );
    const persisted: Array<{ id: string; ncm: string | null }> = [];
    const deps = {
      client,
      store,
      loadContext: async (id: string) => contexts.get(id) ?? { kind: 'skip' as const },
      persist: async (product: { id: string }, enrichment: ReturnType<typeof parseEnrichmentResponse>) => {
        persisted.push({ id: product.id, ncm: enrichment.ncm });
        return { suggested: true };
      },
    };

    const sent = await submitEnrichmentBatch(['p1', 'p2', 'p3'], deps);
    expect(sent).toMatchObject({ submitted: 2, jobs: ['batches/abc'], skipped: 1 });
    expect(created[0]).toHaveLength(2);
    expect((await store.list()).map((job) => job.productIds)).toEqual([['p1', 'p2']]);
    expect((await getUsage()).calls).toBe(2);

    expect(await pollEnrichmentBatches(deps)).toMatchObject({ pending: 1, completed: 0 });
    expect(persisted).toEqual([]);

    state = 'JOB_STATE_SUCCEEDED';
    expect(await pollEnrichmentBatches(deps)).toMatchObject({ completed: 1, suggestions: 1 });
    expect(persisted).toEqual([{ id: 'p1', ncm: '85362000' }]);
    expect(await store.list()).toEqual([]);
    const usage = await getUsage();
    expect(usage).toMatchObject({ batchInput: 1000, batchOutput: 110, input: 0 });
  });
});
