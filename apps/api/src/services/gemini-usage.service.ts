import { env } from '../config/env.js';
import { getRedis } from '../lib/redis.js';
import { logger } from '../lib/logger.js';

/**
 * Consumo do Gemini por dia (dia do Pacífico — a cota do Google vira à
 * meia-noite PST/PDT). Contadores no Redis:
 *   gemini:day:YYYY-MM-DD:calls | :tokens | :input | :output | :cached
 *   (+ :batch_input / :batch_output para o desconto da Batch API)
 * O hard cap é verificado ANTES de cada chamada; sem Redis, nada é chamado
 * (falha fechada, como a cota do Bling).
 */

export interface UsageStore {
  incrBy(key: string, amount: number): Promise<number>;
  getMany(keys: string[]): Promise<Array<string | null>>;
  /** SET NX com TTL: true se gravou (primeira vez). */
  setOnce(key: string, ttlSeconds: number): Promise<boolean>;
  expire(key: string, ttlSeconds: number): Promise<void>;
}

const RETENTION_SECONDS = 45 * 24 * 60 * 60;
const FIELDS = ['calls', 'tokens', 'input', 'output', 'cached', 'batch_input', 'batch_output'] as const;
type Field = (typeof FIELDS)[number];

export class GeminiDailyCapError extends Error {
  constructor(readonly resumeAt: Date, readonly calls: number, readonly tokens: number) {
    super(`Gemini hard cap atingido: ${calls} chamadas, ${tokens} tokens. Pipeline pausado até amanhã.`);
    this.name = 'GeminiDailyCapError';
  }
}

export class GeminiUsageUnavailableError extends Error {
  constructor(cause: string) {
    super(`Contador de consumo do Gemini indisponível (Redis): ${cause}. Nenhuma chamada foi feita.`);
    this.name = 'GeminiUsageUnavailableError';
  }
}

function memoryStore(): UsageStore {
  const data = new Map<string, number>();
  const once = new Set<string>();
  return {
    incrBy: async (key, amount) => {
      const next = (data.get(key) ?? 0) + amount;
      data.set(key, next);
      return next;
    },
    getMany: async (keys) => keys.map((key) => (data.has(key) ? String(data.get(key)) : null)),
    setOnce: async (key) => {
      if (once.has(key)) return false;
      once.add(key);
      data.set(key, 1);
      return true;
    },
    expire: async () => undefined,
  };
}

interface UsageRedis {
  incrby(key: string, amount: number): Promise<number>;
  mget(...keys: string[]): Promise<Array<string | null>>;
  set(key: string, value: string, mode: 'EX', ttl: number, flag: 'NX'): Promise<'OK' | null>;
  expire(key: string, ttl: number): Promise<number>;
}

function redisStore(): UsageStore {
  const client = getRedis() as Partial<UsageRedis>;
  if (typeof client.incrby !== 'function' || typeof client.mget !== 'function') {
    throw new GeminiUsageUnavailableError('cliente Redis sem suporte a contadores');
  }
  const redis = client as UsageRedis;
  return {
    incrBy: (key, amount) => redis.incrby(key, amount),
    getMany: (keys) => redis.mget(...keys),
    setOnce: async (key, ttl) => (await redis.set(key, '1', 'EX', ttl, 'NX')) === 'OK',
    expire: async (key, ttl) => {
      await redis.expire(key, ttl);
    },
  };
}

let storeOverride: UsageStore | null = null;
let testStore: UsageStore | null = null;

export function setGeminiUsageStoreForTests(store: UsageStore | null): void {
  storeOverride = store;
}

function store(): UsageStore {
  if (storeOverride) return storeOverride;
  if (process.env.VITEST === 'true') return (testStore ??= memoryStore());
  return redisStore();
}

export { memoryStore as createMemoryUsageStore };

/** Data do Pacífico (America/Los_Angeles) no formato YYYY-MM-DD. */
export function pacificDay(now = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now);
}

/** Próxima meia-noite do Pacífico (vira a cota do Google). */
export function nextPacificMidnight(now = new Date()): Date {
  const day = pacificDay(now);
  // Avança hora a hora até a data do Pacífico mudar; depois recua ao início da hora.
  let probe = new Date(now.getTime());
  for (let i = 0; i < 26 && pacificDay(probe) === day; i += 1) probe = new Date(probe.getTime() + 60 * 60 * 1000);
  for (let i = 0; i < 60 && pacificDay(new Date(probe.getTime() - 60 * 1000)) !== day; i += 1) {
    probe = new Date(probe.getTime() - 60 * 1000);
  }
  return new Date(Math.floor(probe.getTime() / 60_000) * 60_000);
}

function key(day: string, field: Field | 'alert80' | 'anomaly' | 'batch_fallback' | 'extra_calls' | 'extra_tokens'): string {
  return `gemini:day:${day}:${field}`;
}

/**
 * Override manual do hard cap (admin forçando um lote): soma extra_calls/
 * extra_tokens aos limites do dia, com o mesmo TTL do contador. Reserva e
 * leitura de `remainingGeminiCalls` usam o limite efetivo (env + extra).
 */
export async function grantGeminiCapOverride(extraCalls: number, extraTokens: number, now = new Date()): Promise<{ extraCalls: number; extraTokens: number }> {
  const day = pacificDay(now);
  const calls = await store().incrBy(key(day, 'extra_calls'), Math.max(0, Math.floor(extraCalls)));
  await store().expire(key(day, 'extra_calls'), RETENTION_SECONDS);
  const tokens = await store().incrBy(key(day, 'extra_tokens'), Math.max(0, Math.floor(extraTokens)));
  await store().expire(key(day, 'extra_tokens'), RETENTION_SECONDS);
  return { extraCalls: calls, extraTokens: tokens };
}

async function capOverride(day: string): Promise<{ extraCalls: number; extraTokens: number }> {
  try {
    const [calls, tokens] = await store().getMany([key(day, 'extra_calls'), key(day, 'extra_tokens')]);
    return { extraCalls: Number(calls ?? 0) || 0, extraTokens: Number(tokens ?? 0) || 0 };
  } catch {
    return { extraCalls: 0, extraTokens: 0 };
  }
}

export interface DailyUsage {
  day: string;
  calls: number;
  tokens: number;
  input: number;
  output: number;
  cached: number;
  batchInput: number;
  batchOutput: number;
  costBrl: number;
}

/** Custo estimado: síncrono a preço cheio, Batch API pela metade. Tokens de cache contam como entrada. */
export function estimateCostBrl(usage: Omit<DailyUsage, 'day' | 'costBrl'>): number {
  const usd =
    (usage.input * env.AI_PRICE_INPUT_USD_PER_MTOK + usage.output * env.AI_PRICE_OUTPUT_USD_PER_MTOK) / 1_000_000 +
    (usage.batchInput * env.AI_PRICE_INPUT_USD_PER_MTOK + usage.batchOutput * env.AI_PRICE_OUTPUT_USD_PER_MTOK) / 2_000_000;
  return Math.round(usd * env.AI_USD_BRL * 100) / 100;
}

async function readDay(day: string): Promise<DailyUsage> {
  const values = await store().getMany(FIELDS.map((field) => key(day, field)));
  const [calls, tokens, input, output, cached, batchInput, batchOutput] = values.map((value) => Number(value ?? 0) || 0);
  const usage = { calls, tokens, input, output, cached, batchInput, batchOutput };
  return { day, ...usage, costBrl: estimateCostBrl(usage) };
}

export async function getUsage(day = pacificDay()): Promise<DailyUsage> {
  try {
    return await readDay(day);
  } catch (error) {
    if (error instanceof GeminiUsageUnavailableError) throw error;
    throw new GeminiUsageUnavailableError(error instanceof Error ? error.message : String(error));
  }
}

/**
 * Reserva `calls` chamadas ANTES de falar com o Gemini (INCRBY atômico: jobs
 * concorrentes não passam do limite). Se estourar, devolve a reserva e lança
 * GeminiDailyCapError. Chamada que falha (ex.: 402) continua contada — é uma
 * tentativa real. Limite 0 = nenhuma chamada.
 */
export async function reserveGeminiCalls(calls = 1, now = new Date()): Promise<void> {
  const day = pacificDay(now);
  let reserved: number;
  let tokens: number;
  let extraCalls = 0;
  let extraTokens = 0;
  try {
    reserved = await store().incrBy(key(day, 'calls'), calls);
    await store().expire(key(day, 'calls'), RETENTION_SECONDS);
    const [tokensRaw, extraCallsRaw, extraTokensRaw] = await store().getMany([key(day, 'tokens'), key(day, 'extra_calls'), key(day, 'extra_tokens')]);
    tokens = Number(tokensRaw ?? 0) || 0;
    extraCalls = Number(extraCallsRaw ?? 0) || 0;
    extraTokens = Number(extraTokensRaw ?? 0) || 0;
  } catch (error) {
    if (error instanceof GeminiUsageUnavailableError) throw error;
    throw new GeminiUsageUnavailableError(error instanceof Error ? error.message : String(error));
  }
  const callLimit = env.AI_DAILY_CALL_LIMIT + extraCalls;
  const tokenLimit = env.AI_DAILY_TOKEN_LIMIT + extraTokens;
  if (reserved > callLimit || tokens >= tokenLimit) {
    await store().incrBy(key(day, 'calls'), -calls);
    const usage = { day, calls: reserved - calls, tokens };
    const error = new GeminiDailyCapError(nextPacificMidnight(now), usage.calls, usage.tokens);
    if (await store().setOnce(`${key(usage.day, 'calls')}:cap-logged`, RETENTION_SECONDS).catch(() => false)) {
      logger.error(error.message, {
        calls: usage.calls,
        tokens: usage.tokens,
        callLimit,
        tokenLimit,
        resumeAt: error.resumeAt.toISOString(),
      });
    }
    throw error;
  }
}

/** Quantas chamadas ainda cabem hoje (para dimensionar um lote da Batch API). */
export async function remainingGeminiCalls(now = new Date()): Promise<number> {
  const day = pacificDay(now);
  const usage = await getUsage(day);
  const extra = await capOverride(day);
  if (usage.tokens >= env.AI_DAILY_TOKEN_LIMIT + extra.extraTokens) return 0;
  return Math.max(0, env.AI_DAILY_CALL_LIMIT + extra.extraCalls - usage.calls);
}

export interface TokenUsage {
  prompt?: number | null;
  output?: number | null;
  cached?: number | null;
  total?: number | null;
}

/**
 * Registra os tokens de uma resposta (as chamadas já foram contadas na
 * reserva) e dispara os alertas de 80% e de custo anômalo.
 */
export async function recordGeminiUsage(usage: TokenUsage, options: { batch?: boolean; calls?: number; now?: Date } = {}): Promise<void> {
  const day = pacificDay(options.now);
  const input = Math.max(0, Math.floor(usage.prompt ?? 0));
  const output = Math.max(0, Math.floor(usage.output ?? 0));
  const total = Math.max(0, Math.floor(usage.total ?? input + output));
  const target = store();
  const increments: Array<[Field, number]> = [
    ['calls', options.calls ?? 0],
    ['tokens', total],
    ['cached', Math.max(0, Math.floor(usage.cached ?? 0))],
    [options.batch ? 'batch_input' : 'input', input],
    [options.batch ? 'batch_output' : 'output', output],
  ];
  for (const [field, amount] of increments) {
    if (amount === 0) continue;
    await target.incrBy(key(day, field), amount);
    await target.expire(key(day, field), RETENTION_SECONDS);
  }
  await checkUsageAlerts(day).catch((error: unknown) => {
    logger.warn('Alertas de consumo do Gemini indisponíveis', { error: error instanceof Error ? error.message : String(error) });
  });
}

/** Marca que hoje a Batch API falhou e o pipeline caiu para o tier normal (aviso na Home). */
export async function markBatchFallback(_reason: string, now = new Date()): Promise<void> {
  await store().setOnce(key(pacificDay(now), 'batch_fallback'), RETENTION_SECONDS);
}

export interface UsageAlerts {
  pctCalls: number;
  pctTokens: number;
  near: boolean;
  capReached: boolean;
  anomaly: boolean;
  average7dBrl: number;
  /** A Batch API falhou hoje e produtos foram pelo tier normal (sem desconto). */
  batchFallback: boolean;
}

async function history(days: number, today: string): Promise<DailyUsage[]> {
  const result: DailyUsage[] = [];
  const base = new Date(`${today}T12:00:00Z`);
  for (let i = 1; i <= days; i += 1) {
    result.push(await readDay(new Date(base.getTime() - i * 24 * 60 * 60 * 1000).toISOString().slice(0, 10)));
  }
  return result;
}

export async function usageAlerts(day = pacificDay()): Promise<UsageAlerts & { today: DailyUsage; last7: DailyUsage[] }> {
  const today = await readDay(day);
  const last7 = await history(7, day);
  const [fallbackFlag] = await store().getMany([key(day, 'batch_fallback')]);
  const withCost = last7.filter((item) => item.costBrl > 0);
  const average7dBrl = withCost.length ? Math.round((withCost.reduce((sum, item) => sum + item.costBrl, 0) / withCost.length) * 100) / 100 : 0;
  const pctCalls = env.AI_DAILY_CALL_LIMIT > 0 ? Math.round((today.calls / env.AI_DAILY_CALL_LIMIT) * 100) : 100;
  const pctTokens = env.AI_DAILY_TOKEN_LIMIT > 0 ? Math.round((today.tokens / env.AI_DAILY_TOKEN_LIMIT) * 100) : 100;
  return {
    today,
    last7,
    pctCalls,
    pctTokens,
    near: Math.max(pctCalls, pctTokens) >= 80,
    capReached: today.calls >= env.AI_DAILY_CALL_LIMIT || today.tokens >= env.AI_DAILY_TOKEN_LIMIT,
    anomaly: average7dBrl > 0 && today.costBrl > 2 * average7dBrl,
    average7dBrl,
    batchFallback: Boolean(fallbackFlag),
  };
}

async function checkUsageAlerts(day: string): Promise<void> {
  const alerts = await usageAlerts(day);
  if (alerts.near && (await store().setOnce(key(day, 'alert80'), RETENTION_SECONDS))) {
    logger.warn('Gemini em 80% do hard cap diário', {
      calls: alerts.today.calls,
      tokens: alerts.today.tokens,
      callLimit: env.AI_DAILY_CALL_LIMIT,
      tokenLimit: env.AI_DAILY_TOKEN_LIMIT,
    });
  }
  if (alerts.anomaly && (await store().setOnce(key(day, 'anomaly'), RETENTION_SECONDS))) {
    logger.warn('Custo do Gemini anômalo: mais de 2x a média dos últimos 7 dias', {
      todayBrl: alerts.today.costBrl,
      average7dBrl: alerts.average7dBrl,
    });
  }
}
