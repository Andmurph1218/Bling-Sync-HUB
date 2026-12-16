import { JobType, Queue } from 'bullmq';
import { Redis } from 'ioredis';
import { env } from '../config/env.js';
import { query } from '../db/pool.js';
import { logger } from '../lib/logger.js';
import { medianLatencyMs } from './metrics.js';
import { countAiEnrichmentCandidates } from './ai-enrichment-worker.js';

/** Todas as filas BullMQ do HUB — inclusive as que não apareciam na tela de Problemas. */
export const OPS_QUEUES = [
  { name: 'erp-sync-queue', label: 'Sync do ERP' },
  { name: 'enrichment-queue', label: 'Enriquecimento' },
  { name: 'publish-marketplace', label: 'Publicação' },
  { name: 'catalog-import', label: 'Importação' },
  { name: 'catalog-batch', label: 'Lote do catálogo' },
  { name: 'ai-enrichment-queue', label: 'Enriquecimento IA' },
  { name: 'ai-approval-queue', label: 'Aprovação IA' },
  { name: 'erp-cleanup-queue', label: 'Limpeza ERP' },
] as const;

const OPS_QUEUE_NAMES = new Set<string>(OPS_QUEUES.map((q) => q.name));

export interface OpsQueueJob {
  id: string | undefined;
  name: string;
  state: string;
  failedReason: string | null;
  processedOn: number | null;
  finishedOn: number | null;
}

export interface OpsQueueMetric {
  queue: string;
  label: string;
  waiting: number;
  active: number;
  delayed: number;
  failed: number;
  completed: number;
  latencyMs: number | null;
  available: boolean;
  jobs: OpsQueueJob[];
}

export interface OpsBatch {
  id: string;
  kind: 'ai_approval' | 'broken_format' | 'pilot';
  label: string;
  status: string;
  total: number;
  processed: number;
  succeeded: number;
  failed: number;
  createdAt: string;
  finishedAt: string | null;
}

export interface OpsCron {
  id: string;
  label: string;
  enabled: boolean;
  schedule: string;
  nextRunAt: string | null;
  disabledReason: string | null;
  /** Itens elegíveis para o disparo manual (ex.: frágeis úteis pendentes). */
  candidates?: number;
}

export interface OpsSync {
  status: string;
  total: number;
  processed: number;
  page: number;
  lastCompletedPage: number;
  errorMessage: string | null;
  updatedAt: string | null;
}

export interface OpsBackground {
  queues: OpsQueueMetric[];
  runningBatches: OpsBatch[];
  recentBatches: OpsBatch[];
  crons: OpsCron[];
  sync: OpsSync | null;
  failedTotal: number;
  aiBatchSize: number;
  aiEnrich: {
    batchSize: number;
    priceInputUsdPerMTok: number;
    priceOutputUsdPerMTok: number;
    usdBrl: number;
    dailyCallLimit: number;
    dailyTokenLimit: number;
    batchApiMin: number;
    /** Backlog do lote geral (produtos que ainda precisam passar pela IA). */
    candidates: number;
  };
}

interface JobLike {
  id?: string;
  name: string;
  processedOn?: number;
  finishedOn?: number;
  failedReason?: string;
  getState(): Promise<string>;
}

interface QueueProbe {
  getJobCounts(...types: JobType[]): Promise<Record<string, number>>;
  getJobs(types?: JobType | JobType[], start?: number, end?: number, asc?: boolean): Promise<JobLike[]>;
  getRepeatableJobs?(): Promise<Array<{ name: string; pattern?: string | null; next?: number }>>;
  retryJobs?(opts: { count?: number }): Promise<number>;
  clean?(grace: number, limit: number, type?: string): Promise<string[]>;
}

let connection: Redis | null = null;
const probes = new Map<string, Queue>();

function queueProbe(name: string): Queue {
  if (!connection) {
    connection = new Redis(env.REDIS_URL, { maxRetriesPerRequest: null, lazyConnect: true });
  }
  const existing = probes.get(name);
  if (existing) return existing;
  const created = new Queue(name, { connection });
  probes.set(name, created);
  return created;
}

async function readOpsQueue(name: string, label: string, probe: QueueProbe): Promise<OpsQueueMetric> {
  const counts = await probe.getJobCounts('waiting', 'active', 'delayed', 'failed', 'completed');
  const recent = await probe.getJobs(['active', 'waiting', 'delayed', 'failed', 'completed'], 0, 9);
  const jobs = await Promise.all(
    recent.map(async (job) => ({
      id: job.id,
      name: job.name,
      state: await job.getState().catch(() => 'unknown'),
      failedReason: job.failedReason ? String(job.failedReason).split('\n')[0].slice(0, 200) : null,
      processedOn: job.processedOn ?? null,
      finishedOn: job.finishedOn ?? null,
    }))
  );
  return {
    queue: name,
    label,
    waiting: Number(counts.waiting) || 0,
    active: Number(counts.active) || 0,
    delayed: Number(counts.delayed) || 0,
    failed: Number(counts.failed) || 0,
    completed: Number(counts.completed) || 0,
    latencyMs: medianLatencyMs(recent),
    available: true,
    jobs,
  };
}

function unavailableQueue(name: string, label: string): OpsQueueMetric {
  return { queue: name, label, waiting: 0, active: 0, delayed: 0, failed: 0, completed: 0, latencyMs: null, available: false, jobs: [] };
}

const AI_TAB_LABELS: Record<string, string> = {
  fiscal: 'Aprovação em massa — Fiscal',
  seo: 'Aprovação em massa — SEO',
  name: 'Aprovação em massa — Nome',
  attributes: 'Aprovação em massa — Atributos',
  resend: 'Reenvio de descrição longa',
  resend_short: 'Reenvio de descrição curta',
};

function aiBatchLabel(tab: string | null, total: number): string {
  const base = tab ? AI_TAB_LABELS[tab] ?? `Aprovação em massa — ${tab}` : 'Aprovação em massa';
  return `${base} (${total.toLocaleString('pt-BR')} itens)`;
}

interface BatchRow {
  id: string;
  status: string;
  tab: string | null;
  action: string | null;
  total: number;
  processed: number;
  succeeded: number;
  failed: number;
  deleted: number;
  inactivated: number;
  created_at: Date | string;
  finished_at: Date | string | null;
}

function toIso(value: Date | string | null): string | null {
  if (value == null) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

async function collectBatches(): Promise<{ running: OpsBatch[]; recent: OpsBatch[] }> {
  const ai = await query<BatchRow>(
    `SELECT id::text AS id, status, tab, NULL::text AS action, total, processed, succeeded, failed,
            0 AS deleted, 0 AS inactivated, created_at, finished_at
     FROM ai_approval_batches
     WHERE status = 'running' OR created_at > now() - interval '30 days'
     ORDER BY created_at DESC
     LIMIT 40`
  );
  const broken = await query<BatchRow>(
    `SELECT id::text AS id, status, NULL::text AS tab, action, total, processed,
            (deleted + inactivated) AS succeeded, failed, deleted, inactivated, created_at, finished_at
     FROM broken_format_batches
     WHERE status = 'running' OR created_at > now() - interval '30 days'
     ORDER BY created_at DESC
     LIMIT 40`
  );
  const pilots = await query<{ id: string; status: string; started_at: Date | string }>(
    `SELECT id::text AS id, status, started_at FROM pilot_runs WHERE status = 'active'`
  );
  const all: Array<OpsBatch> = [
    ...ai.rows.map((row) => ({
      id: row.id,
      kind: 'ai_approval' as const,
      label: aiBatchLabel(row.tab, row.total),
      status: row.status,
      total: row.total,
      processed: row.processed,
      succeeded: row.succeeded,
      failed: row.failed,
      createdAt: toIso(row.created_at) ?? '',
      finishedAt: toIso(row.finished_at),
    })),
    ...broken.rows.map((row) => ({
      id: row.id,
      kind: 'broken_format' as const,
      label: `${row.action === 'delete' ? 'Exclusão no Bling' : 'Inativação no Bling'} (${row.total.toLocaleString('pt-BR')} itens)`,
      status: row.status,
      total: row.total,
      processed: row.processed,
      succeeded: row.succeeded,
      failed: row.failed,
      createdAt: toIso(row.created_at) ?? '',
      finishedAt: toIso(row.finished_at),
    })),
    ...pilots.rows.map((row) => ({
      id: row.id,
      kind: 'pilot' as const,
      label: 'Piloto de publicação',
      status: row.status,
      total: 0,
      processed: 0,
      succeeded: 0,
      failed: 0,
      createdAt: toIso(row.started_at) ?? '',
      finishedAt: null,
    })),
  ].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  return {
    running: all.filter((b) => b.status === 'running' || b.status === 'active'),
    recent: all.filter((b) => b.status !== 'running' && b.status !== 'active'),
  };
}

async function collectCrons(probe?: QueueProbe): Promise<OpsCron[]> {
  const crons: OpsCron[] = [];
  const aiProbe = probe ?? (queueProbe('ai-enrichment-queue') as unknown as QueueProbe);
  let autoEnrichNext: string | null = null;
  if (env.AUTO_ENRICH_DAILY) {
    try {
      const repeatable = (await aiProbe.getRepeatableJobs?.()) ?? [];
      const job = repeatable.find((entry) => entry.name === 'auto-enrich');
      autoEnrichNext = job?.next ? new Date(job.next).toISOString() : null;
    } catch {
      autoEnrichNext = null;
    }
  }
  crons.push({
    id: 'auto-enrich',
    label: `Enriquecimento IA diário (${env.AUTO_ENRICH_CRON || '03:00 e 12:00'})`,
    enabled: env.AUTO_ENRICH_DAILY,
    schedule: env.AUTO_ENRICH_CRON || '0 3,12 * * *',
    nextRunAt: autoEnrichNext,
    disabledReason: env.AUTO_ENRICH_DAILY ? null : 'Desligado (config: AUTO_ENRICH_DAILY=false)',
  });
  let usefulCount = 0;
  try {
    const useful = await query<{ n: string }>(
      `SELECT count(*) AS n
       FROM catalog_fragile_candidates c
       JOIN master_products mp ON mp.id = c.product_id
       WHERE c.ai_verdict = 'useful' AND c.status = 'pending'
         AND mp.archived_at IS NULL AND mp.catalog_status = 'active'`
    );
    usefulCount = Number(useful.rows[0]?.n ?? 0);
  } catch {
    usefulCount = 0;
  }
  crons.push({
    id: 'enrich-useful',
    label: 'Enriquecimento de frágeis úteis',
    enabled: usefulCount > 0,
    schedule: 'disparo manual (sob demanda)',
    nextRunAt: null,
    disabledReason: usefulCount === 0 ? 'Nenhum produto útil pendente' : null,
    candidates: usefulCount,
  });
  crons.push({
    id: 'dedup',
    label: 'Detector de duplicidades',
    enabled: true,
    schedule: 'a cada 6h',
    nextRunAt: null,
    disabledReason: null,
  });
  crons.push({
    id: 'reconcile',
    label: 'Reconciliação de anúncios',
    enabled: true,
    schedule: 'a cada 6h (após o detector)',
    nextRunAt: null,
    disabledReason: null,
  });
  return crons;
}

async function collectSync(): Promise<OpsSync | null> {
  const rows = await query<{
    status: string; total: number; processed: number; page: number;
    last_completed_page: number; error_message: string | null; updated_at: Date | string | null;
  }>(`SELECT status, total, processed, page, last_completed_page, error_message, updated_at FROM sync_status WHERE id = 1`);
  const row = rows.rows[0];
  if (!row) return null;
  return {
    status: row.status,
    total: row.total,
    processed: row.processed,
    page: row.page,
    lastCompletedPage: row.last_completed_page,
    errorMessage: row.error_message,
    updatedAt: toIso(row.updated_at),
  };
}

/** Snapshot completo da aba "Processamento em Background". */
export async function collectOpsBackground(
  overrides?: { probes?: Map<string, QueueProbe> }
): Promise<OpsBackground> {
  const queues = await Promise.all(
    OPS_QUEUES.map(async (item) => {
      const probe = overrides?.probes?.get(item.name) ?? (queueProbe(item.name) as unknown as QueueProbe);
      try {
        return await readOpsQueue(item.name, item.label, probe);
      } catch (error) {
        logger.warn('Métrica da fila indisponível', {
          queue: item.name,
          error: error instanceof Error ? error.message : String(error),
        });
        return unavailableQueue(item.name, item.label);
      }
    })
  );
  const [batches, crons, sync, aiCandidates] = await Promise.all([
    collectBatches(),
    collectCrons(overrides?.probes?.get('ai-enrichment-queue')),
    collectSync(),
    countAiEnrichmentCandidates().catch(() => 0),
  ]);
  const failedTotal =
    queues.reduce((sum, queue) => sum + queue.failed, 0) +
    batches.running.reduce((sum, batch) => sum + batch.failed, 0);
  return {
    queues,
    runningBatches: batches.running,
    recentBatches: batches.recent,
    crons,
    sync,
    failedTotal,
    aiBatchSize: env.AI_BATCH_SIZE,
    aiEnrich: {
      batchSize: env.AI_BATCH_SIZE,
      priceInputUsdPerMTok: env.AI_PRICE_INPUT_USD_PER_MTOK,
      priceOutputUsdPerMTok: env.AI_PRICE_OUTPUT_USD_PER_MTOK,
      usdBrl: env.AI_USD_BRL,
      dailyCallLimit: env.AI_DAILY_CALL_LIMIT,
      dailyTokenLimit: env.AI_DAILY_TOKEN_LIMIT,
      batchApiMin: env.AI_BATCH_API_MIN,
      candidates: aiCandidates,
    },
  };
}

export async function retryFailedJobs(queueName: string): Promise<{ retried: number }> {
  if (!OPS_QUEUE_NAMES.has(queueName)) {
    throw Object.assign(new Error('Fila desconhecida.'), { code: 'unknown_queue' });
  }
  const queue = queueProbe(queueName);
  const failed = await queue.getJobs(['failed'], 0, 999);
  for (const job of failed) {
    await job.retry().catch(() => undefined);
  }
  return { retried: failed.length };
}

export async function cleanCompletedJobs(queueName: string): Promise<{ cleaned: number }> {
  if (!OPS_QUEUE_NAMES.has(queueName)) {
    throw Object.assign(new Error('Fila desconhecida.'), { code: 'unknown_queue' });
  }
  const queue = queueProbe(queueName);
  const removed = await queue.clean(0, 1000, 'completed');
  return { cleaned: removed.length };
}
