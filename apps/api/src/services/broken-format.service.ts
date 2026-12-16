import { Queue, Worker } from 'bullmq';
import { Redis } from 'ioredis';
import { env } from '../config/env.js';
import { loadConnectors } from '../connectors/load.js';
import { activeErpConnector } from '../connectors/strategy/factory.js';
import { ErpConnector } from '../connectors/strategy/types.js';
import { query, withTransaction } from '../db/pool.js';
import { logger } from '../lib/logger.js';

/**
 * Cadastro quebrado no Bling — produtos que nenhum PATCH consegue gravar:
 *  - `V` com `variacoes: []` (snapshot);
 *  - `E` sem `estrutura.componentes` (snapshot);
 *  - recusados pelo Bling por variações ("Obrigatório informar as variações",
 *    "variações possuem erros", "variação já cadastrada") DEPOIS do último
 *    snapshot — o snapshot pode estar desatualizado.
 * Esses produtos saem da Aprovação IA (as sugestões ficam 'pending', só
 * escondidas) e ganham uma aba com exclusão/inativação em massa. Quando o sync
 * traz o cadastro corrigido (snapshot novo e válido), o produto deixa de ser
 * quebrado e as sugestões voltam a aparecer — sem nenhuma ação.
 */

export type BrokenReason = 'V_sem_variacoes' | 'E_sem_componentes' | 'variacoes_com_erro' | 'erro_erp';

export const BROKEN_REASON_LABEL: Record<BrokenReason, string> = {
  V_sem_variacoes: 'Com variações, sem nenhuma variação',
  E_sem_componentes: 'Com composição, sem componentes',
  variacoes_com_erro: 'Bling recusou as variações',
  erro_erp: 'Bling recusou o cadastro (4xx)',
};

const REJECTED_PATTERNS = [
  "i.error LIKE 'Obrigat%varia%'",
  "i.error LIKE '%Obrigat%componente%'",
  "i.error LIKE '%variações possuem erros%'",
  "i.error LIKE '%A variação %já foi cadastrada%'",
].join(' OR ');

/** Produto ativo + motivo. Uma consulta; sem subconsulta correlacionada (pg-mem). */
const BROKEN_SQL = `
  SELECT mp.id::text AS product_id,
         CASE
           WHEN mp.last_bling_snapshot->>'formato' = 'V' AND mp.last_bling_snapshot->'variacoes' = '[]'::jsonb THEN 'V_sem_variacoes'
           WHEN mp.last_bling_snapshot->>'formato' = 'E'
                AND COALESCE(mp.last_bling_snapshot->'estrutura'->'componentes', '[]'::jsonb) = '[]'::jsonb THEN 'E_sem_componentes'
           WHEN rj.product_id IS NOT NULL AND (mp.erp_snapshot_at IS NULL OR mp.erp_snapshot_at < rj.last_fail) THEN
             CASE WHEN rj.empty_structure AND rj.composition THEN 'E_sem_componentes'
                  WHEN rj.empty_structure THEN 'V_sem_variacoes'
                  ELSE 'variacoes_com_erro' END
           WHEN bl.product_id IS NOT NULL AND (mp.erp_snapshot_at IS NULL OR mp.erp_snapshot_at <= bl.last_blocked) THEN 'erro_erp'
         END AS reason,
         COALESCE(rj.last_error, bl.blocked_reason) AS last_error
  FROM master_products mp
  LEFT JOIN (
    SELECT s.product_id, max(i.processed_at) AS last_fail, max(i.error) AS last_error,
           bool_or(i.error LIKE '%componente%') AS composition,
           bool_or(i.error LIKE 'Obrigat%varia%' OR i.error LIKE '%Obrigat%componente%') AS empty_structure
    FROM ai_approval_batch_items i
    JOIN ai_enrichment_suggestions s ON s.id = i.suggestion_id
    WHERE i.status = 'failed' AND (${REJECTED_PATTERNS})
    GROUP BY s.product_id
  ) rj ON rj.product_id = mp.id
  LEFT JOIN (
    SELECT s.product_id, max(s.blocked_at) AS last_blocked, max(s.blocked_reason) AS blocked_reason
    FROM ai_enrichment_suggestions s
    WHERE s.status = 'blocked'
    GROUP BY s.product_id
  ) bl ON bl.product_id = mp.id
  WHERE mp.catalog_status = 'active' AND mp.archived_at IS NULL
    AND trim(mp.erp_id) <> ''
    AND (mp.last_bling_snapshot->>'formato' IN ('V', 'E') OR rj.product_id IS NOT NULL OR bl.product_id IS NOT NULL)`;

interface BrokenRow {
  product_id: string;
  reason: BrokenReason | null;
  last_error: string | null;
}

const CACHE_MS = 60_000;
let cache: { at: number; map: Map<string, { reason: BrokenReason; lastError: string | null }> } | null = null;

export function invalidateBrokenFormatCache(): void {
  cache = null;
}

/**
 * Conjunto atual de quebrados (produto → motivo). A consulta custa ~1,5 s em
 * produção, então a Aprovação IA reaproveita por 60 s; ações da aba invalidam.
 */
export async function brokenFormatProducts(): Promise<Map<string, { reason: BrokenReason; lastError: string | null }>> {
  if (cache && Date.now() - cache.at < CACHE_MS) return cache.map;
  // Auto-unblock: snapshot novo (erp_snapshot_at > blocked_at) indica que o
  // cadastro foi corrigido no Bling — a sugestão volta para 'pending'.
  // Em duas consultas: pg-mem não resolve UPDATE ... FROM nem subquery
  // correlacionada no UPDATE.
  const releasable = await query<{ id: string }>(
    `SELECT s.id::text AS id
     FROM ai_enrichment_suggestions s
     JOIN master_products mp ON mp.id::text = s.product_id::text
     WHERE s.status = 'blocked'
       AND mp.erp_snapshot_at IS NOT NULL AND mp.erp_snapshot_at > s.blocked_at`
  );
  for (const row of releasable.rows) {
    await query(
      `UPDATE ai_enrichment_suggestions
       SET status = 'pending', blocked_at = NULL, blocked_reason = NULL
       WHERE status = 'blocked' AND id::text = $1`,
      [row.id]
    );
  }
  const rows = await query<BrokenRow>(BROKEN_SQL);
  const map = new Map<string, { reason: BrokenReason; lastError: string | null }>();
  for (const row of rows.rows) {
    if (row.reason) map.set(row.product_id, { reason: row.reason, lastError: row.last_error });
  }
  cache = { at: Date.now(), map };
  return map;
}

export async function brokenFormatProductIds(): Promise<string[]> {
  return [...(await brokenFormatProducts()).keys()];
}

export function brokenCounts(map: Map<string, { reason: BrokenReason }>): Record<BrokenReason, number> & { total: number } {
  const counts = { V_sem_variacoes: 0, E_sem_componentes: 0, variacoes_com_erro: 0, erro_erp: 0, total: map.size };
  for (const item of map.values()) counts[item.reason] += 1;
  return counts;
}

export type BlingStatus = 'active' | 'inactivated' | 'deleted' | 'error';

export interface BrokenProductItem {
  productId: string;
  erpId: string;
  sku: string | null;
  name: string | null;
  formato: string | null;
  reason: BrokenReason | null;
  reasonLabel: string | null;
  blingStatus: BlingStatus;
  blingError: string | null;
  blingStatusAt: string | null;
  pendingSuggestions: number;
  suggestionId: string | null;
  blingUrl: string;
}

/** Tela de edição do produto no Bling (link "Abrir no Bling"). */
export function blingProductUrl(erpId: string): string {
  return `https://www.bling.com.br/produtos.php#edit/${encodeURIComponent(erpId)}`;
}

/**
 * Lista paginada: os quebrados ativos + os que a aba excluiu/inativou nas
 * últimas 24 h (o operador vê o resultado da ação na mesma linha).
 */
export async function listBrokenFormatProducts(options: { page: number; pageSize: number }): Promise<{
  items: BrokenProductItem[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
  counts: Record<BrokenReason, number> & { total: number };
}> {
  const broken = await brokenFormatProducts();
  const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const ids = [...broken.keys()];
  const rows = await query<{
    id: string; erp_id: string; erp_sku: string | null; name: string | null; formato: string | null;
    archived_at: string | null; bling_sync_status: string | null; bling_sync_error: string | null; bling_sync_at: string | null;
  }>(
    `SELECT mp.id::text AS id, mp.erp_id, mp.erp_sku, mp.name, mp.last_bling_snapshot->>'formato' AS formato,
            mp.archived_at, mp.bling_sync_status, mp.bling_sync_error, mp.bling_sync_at
     FROM master_products mp
     WHERE mp.id::text = ANY($1::text[])
        OR (mp.bling_sync_status IN ('deleted', 'inactivated') AND mp.bling_sync_at >= $2)`,
    [ids, since]
  );
  const suggestions = await query<{ product_id: string; pending: number; first_id: string | null }>(
    `SELECT s.product_id::text AS product_id, count(*)::int AS pending, min(s.id::text) AS first_id
     FROM ai_enrichment_suggestions s
     WHERE s.status IN ('pending', 'blocked') AND s.product_id::text = ANY($1::text[])
     GROUP BY s.product_id`,
    [rows.rows.map((row) => row.id)]
  );
  const pendingBy = new Map(suggestions.rows.map((row) => [row.product_id, row]));
  const all = rows.rows
    .map((row): BrokenProductItem => {
      const info = broken.get(row.id);
      const status: BlingStatus =
        row.bling_sync_status === 'deleted' || row.bling_sync_status === 'inactivated' || row.bling_sync_status === 'error'
          ? row.bling_sync_status
          : 'active';
      return {
        productId: row.id,
        erpId: row.erp_id,
        sku: row.erp_sku,
        name: row.name,
        formato: row.formato,
        reason: info?.reason ?? null,
        reasonLabel: info
          ? info.reason === 'erro_erp' && info.lastError
            ? `Bling recusou o cadastro: ${info.lastError}`
            : BROKEN_REASON_LABEL[info.reason]
          : null,
        blingStatus: status,
        blingError: status === 'error' ? row.bling_sync_error ?? info?.lastError ?? null : null,
        blingStatusAt: row.bling_sync_at ? new Date(row.bling_sync_at).toISOString() : null,
        pendingSuggestions: pendingBy.get(row.id)?.pending ?? 0,
        suggestionId: pendingBy.get(row.id)?.first_id ?? null,
        blingUrl: blingProductUrl(row.erp_id),
      };
    })
    // Pendentes de ação primeiro; dentro do grupo, por SKU.
    .sort((a, b) => Number(a.blingStatus === 'deleted' || a.blingStatus === 'inactivated') - Number(b.blingStatus === 'deleted' || b.blingStatus === 'inactivated')
      || (a.sku ?? '').localeCompare(b.sku ?? ''));
  const pageSize = options.pageSize;
  const totalPages = Math.max(1, Math.ceil(all.length / pageSize));
  const page = Math.min(Math.max(1, options.page), totalPages);
  return {
    items: all.slice((page - 1) * pageSize, page * pageSize),
    total: all.length,
    page,
    pageSize,
    totalPages,
    counts: brokenCounts(broken),
  };
}

// ---------------------------------------------------------------------------
// Limpeza em lote: erp-cleanup-queue, limitador global do Bling (3 req/s).
// ---------------------------------------------------------------------------

export type CleanupAction = 'delete' | 'inactivate';
export const ERP_CLEANUP_QUEUE_NAME = 'erp-cleanup-queue';
const ENQUEUE_CHUNK = 50;

interface CleanupJob {
  batchId: string;
  productId: string;
  action: CleanupAction;
}

let queue: Queue<CleanupJob> | null = null;
let worker: Worker<CleanupJob> | null = null;
let connectorOverride: ErpConnector | null = null;

/** Testes injetam o conector simulado. */
export function setCleanupConnectorForTests(connector: ErpConnector | null): void {
  connectorOverride = connector;
}

function connection(): Redis {
  return new Redis(env.REDIS_URL, { maxRetriesPerRequest: null });
}

function cleanupQueue(): Queue<CleanupJob> {
  if (!queue) queue = new Queue<CleanupJob>(ERP_CLEANUP_QUEUE_NAME, { connection: connection() });
  return queue;
}

type Outcome = { status: 'deleted' | 'inactivated' | 'skipped'; detail?: string } | { status: 'failed'; error: string };

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Um produto: DELETE no Bling; 4xx (pedidos/NF vinculados) → inativa
 * (PATCH /produtos/{id}/situacoes). Produto já arquivado → 'skipped' sem
 * chamada (idempotente: 2 lotes no mesmo produto não geram 2 escritas).
 */
async function cleanupProduct(productId: string, action: CleanupAction): Promise<Outcome> {
  const row = await query<{ erp_id: string; archived_at: string | null; bling_sync_status: string | null; name: string | null }>(
    `SELECT erp_id, archived_at, bling_sync_status, name FROM master_products WHERE id::text = $1`,
    [productId]
  );
  const product = row.rows[0];
  if (!product) return { status: 'failed', error: 'Produto não encontrado no HUB.' };
  if (product.archived_at) return { status: 'skipped', detail: `Já arquivado (${product.bling_sync_status ?? 'sem ação no Bling'}).` };
  if (!connectorOverride) await loadConnectors();
  const erp = connectorOverride ?? activeErpConnector();
  if (!erp.inactivateProduct || (action === 'delete' && !erp.deleteProduct)) {
    return { status: 'failed', error: 'O ERP ativo não aceita exclusão/inativação de cadastro.' };
  }

  let outcome: Outcome;
  try {
    if (action === 'delete') {
      const { status } = await erp.deleteProduct!(product.erp_id);
      if (status < 300 || status === 404) {
        outcome = { status: 'deleted', detail: status === 404 ? 'Já não existia no Bling.' : undefined };
      } else if (status >= 400 && status < 500) {
        // Vínculo com pedidos/NF: o Bling não exclui — inativa (fallback).
        await erp.inactivateProduct(product.erp_id);
        outcome = { status: 'inactivated', detail: `Exclusão recusada (HTTP ${status}); inativado.` };
      } else {
        outcome = { status: 'failed', error: `Bling respondeu HTTP ${status} na exclusão; nada foi alterado no HUB.` };
      }
    } else {
      await erp.inactivateProduct(product.erp_id);
      outcome = { status: 'inactivated' };
    }
  } catch (error) {
    outcome = { status: 'failed', error: message(error) };
  }

  if (outcome.status === 'failed') {
    await query(
      `UPDATE master_products SET bling_sync_status = 'error', bling_sync_error = $2, bling_sync_at = now() WHERE id::text = $1`,
      [productId, outcome.error]
    );
    logger.warn('Cadastro quebrado: falha no Bling', { productId, erpId: product.erp_id, action, error: outcome.error });
    return outcome;
  }
  const resolved = outcome.status === 'deleted' ? 'resolved_by_delete' : 'resolved_by_inactivate';
  await withTransaction(async (client) => {
    await client.query(
      `UPDATE master_products
       SET archived_at = now(), bling_sync_status = $2, bling_sync_error = NULL, bling_sync_at = now(), updated_at = now()
       WHERE id::text = $1 AND archived_at IS NULL`,
      [productId, outcome.status]
    );
    await client.query(
      `UPDATE ai_enrichment_suggestions SET status = $2, reviewed_at = now()
       WHERE product_id::text = $1 AND status = 'pending'`,
      [productId, resolved]
    );
  });
  logger.info(`Cadastro quebrado ${outcome.status === 'deleted' ? 'excluído' : 'inativado'} no Bling`, {
    productId, erpId: product.erp_id, name: product.name, action, detail: outcome.detail,
  });
  return outcome;
}

export async function processCleanupItem(job: CleanupJob): Promise<Outcome> {
  const outcome = await cleanupProduct(job.productId, job.action);
  await withTransaction(async (client) => {
    const item = await client.query<{ status: string }>(
      `UPDATE broken_format_batch_items SET status = $3, error = $4, processed_at = now()
       WHERE batch_id::text = $1 AND product_id::text = $2 AND status = 'queued'
       RETURNING status`,
      [job.batchId, job.productId, outcome.status, outcome.status === 'failed' ? outcome.error : outcome.detail ?? null]
    );
    if (!item.rows[0]) return;
    await client.query(
      `UPDATE broken_format_batches
       SET processed = processed + 1,
           deleted = deleted + $2, inactivated = inactivated + $3, skipped = skipped + $4, failed = failed + $5,
           status = CASE WHEN processed + 1 >= total THEN 'done' ELSE status END,
           finished_at = CASE WHEN processed + 1 >= total THEN now() ELSE finished_at END
       WHERE id::text = $1`,
      [
        job.batchId,
        outcome.status === 'deleted' ? 1 : 0,
        outcome.status === 'inactivated' ? 1 : 0,
        outcome.status === 'skipped' ? 1 : 0,
        outcome.status === 'failed' ? 1 : 0,
      ]
    );
  });
  invalidateBrokenFormatCache();
  return outcome;
}

async function addJobs(jobs: CleanupJob[]): Promise<void> {
  for (let start = 0; start < jobs.length; start += ENQUEUE_CHUNK) {
    for (const job of jobs.slice(start, start + ENQUEUE_CHUNK)) {
      await cleanupQueue().add('cleanup', job, {
        jobId: `erp-cleanup-${job.batchId}-${job.productId}`,
        removeOnComplete: 50,
        removeOnFail: 50,
        attempts: 1,
      });
    }
  }
}

/**
 * Cria o lote e enfileira 1 job por produto ativo. Já arquivado ou já na fila
 * de um lote em andamento → `skipped` (não entra). Responde na hora.
 */
export async function enqueueBrokenFormatCleanup(
  action: CleanupAction,
  productIds: string[],
  userId: string | null
): Promise<{ batchId: string; queued: number; skipped: number }> {
  const unique = [...new Set(productIds)];
  const found = unique.length
    ? await query<{ id: string; archived_at: string | null; erp_id: string | null }>(
        `SELECT mp.id::text AS id, mp.archived_at, mp.erp_id FROM master_products mp WHERE mp.id::text = ANY($1::text[])`,
        [unique]
      )
    : { rows: [] };
  const active = { rows: found.rows.filter((row) => !row.archived_at && (row.erp_id ?? '').trim() !== '') };
  const locked = unique.length
    ? await query<{ id: string }>(
        `SELECT i.product_id::text AS id FROM broken_format_batch_items i
         JOIN broken_format_batches b ON b.id = i.batch_id
         WHERE i.status = 'queued' AND b.status = 'running' AND i.product_id::text = ANY($1::text[])`,
        [unique]
      )
    : { rows: [] };
  const lockedIds = new Set(locked.rows.map((row) => row.id));
  const activeIds = new Set(active.rows.map((row) => row.id));
  const pending = unique.filter((id) => activeIds.has(id) && !lockedIds.has(id));
  const batch = await query<{ id: string }>(
    `INSERT INTO broken_format_batches (action, status, total, created_by, finished_at)
     VALUES ($1, $2, $3, $4, $5) RETURNING id::text AS id`,
    [action, pending.length ? 'running' : 'done', pending.length, userId, pending.length ? null : new Date().toISOString()]
  );
  const batchId = batch.rows[0]!.id;
  for (const productId of pending) {
    await query(`INSERT INTO broken_format_batch_items (batch_id, product_id) VALUES ($1, $2)`, [batchId, productId]);
  }
  logger.info('Cadastro quebrado: lote criado', { batchId, action, queued: pending.length, skipped: productIds.length - pending.length });
  if (process.env.VITEST === 'true') {
    for (const productId of pending) await processCleanupItem({ batchId, productId, action });
  } else {
    await addJobs(pending.map((productId) => ({ batchId, productId, action })));
  }
  return { batchId, queued: pending.length, skipped: productIds.length - pending.length };
}

export async function getCleanupStatus(batchId?: string): Promise<{
  id: string; action: CleanupAction; running: boolean; total: number; processed: number;
  deleted: number; inactivated: number; skipped: number; failed: number;
  errors: Array<{ productId: string; sku: string | null; error: string }>;
} | null> {
  const batch = await query<{
    id: string; action: CleanupAction; status: string; total: number; processed: number;
    deleted: number; inactivated: number; skipped: number; failed: number;
  }>(
    `SELECT id::text AS id, action, status, total, processed, deleted, inactivated, skipped, failed
     FROM broken_format_batches ${batchId ? 'WHERE id::text = $1' : 'ORDER BY created_at DESC LIMIT 1'}`,
    batchId ? [batchId] : []
  );
  const row = batch.rows[0];
  if (!row) return null;
  const errors = await query<{ product_id: string; sku: string | null; error: string }>(
    `SELECT i.product_id::text AS product_id, mp.erp_sku AS sku, i.error
     FROM broken_format_batch_items i JOIN master_products mp ON mp.id = i.product_id
     WHERE i.batch_id::text = $1 AND i.status = 'failed'
     ORDER BY i.processed_at DESC LIMIT 50`,
    [row.id]
  );
  return {
    id: row.id,
    action: row.action,
    running: row.status === 'running',
    total: row.total,
    processed: row.processed,
    deleted: row.deleted,
    inactivated: row.inactivated,
    skipped: row.skipped,
    failed: row.failed,
    errors: errors.rows.map((item) => ({ productId: item.product_id, sku: item.sku, error: item.error })),
  };
}

/** Restart no meio do lote: reenfileira os itens 'queued' (jobId do lote evita duplicar). */
async function requeueOrphans(): Promise<number> {
  const rows = await query<{ batch_id: string; product_id: string; action: CleanupAction }>(
    `SELECT i.batch_id::text AS batch_id, i.product_id::text AS product_id, b.action
     FROM broken_format_batch_items i JOIN broken_format_batches b ON b.id = i.batch_id
     WHERE i.status = 'queued' AND b.status = 'running'`
  );
  await addJobs(rows.rows.map((row) => ({ batchId: row.batch_id, productId: row.product_id, action: row.action })));
  return rows.rows.length;
}

/** 3 jobs/s, 1 por vez: delete + fallback são até 2 chamadas, e o limitador global segura os 3 req/s. */
export function startErpCleanupWorker(): Worker<CleanupJob> {
  if (worker) return worker;
  worker = new Worker<CleanupJob>(
    ERP_CLEANUP_QUEUE_NAME,
    async (job) => {
      try {
        await processCleanupItem(job.data);
      } catch (error) {
        logger.error('Cadastro quebrado: falha de infraestrutura no item', { jobId: job.id, error: message(error) });
        await processCleanupItemFailure(job.data, message(error)).catch(() => undefined);
      }
    },
    { connection: connection(), concurrency: 1, limiter: { max: 3, duration: 1_000 }, lockDuration: 120_000 }
  );
  void requeueOrphans()
    .then((count) => {
      if (count > 0) logger.info('Cadastro quebrado: itens órfãos reenfileirados', { count });
    })
    .catch((error: unknown) => logger.error('Cadastro quebrado: falha ao reenfileirar órfãos', { error: message(error) }));
  return worker;
}

async function processCleanupItemFailure(job: CleanupJob, error: string): Promise<void> {
  await withTransaction(async (client) => {
    const item = await client.query<{ status: string }>(
      `UPDATE broken_format_batch_items SET status = 'failed', error = $3, processed_at = now()
       WHERE batch_id::text = $1 AND product_id::text = $2 AND status = 'queued' RETURNING status`,
      [job.batchId, job.productId, error]
    );
    if (!item.rows[0]) return;
    await client.query(
      `UPDATE broken_format_batches
       SET processed = processed + 1, failed = failed + 1,
           status = CASE WHEN processed + 1 >= total THEN 'done' ELSE status END,
           finished_at = CASE WHEN processed + 1 >= total THEN now() ELSE finished_at END
       WHERE id::text = $1`,
      [job.batchId]
    );
  });
}
