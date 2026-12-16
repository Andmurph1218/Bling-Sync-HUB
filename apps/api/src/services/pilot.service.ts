import fs from 'node:fs';
import path from 'node:path';
import { completenessOkSql } from '../catalog/list.js';
import { ACTIVE_CATALOG_CHANNELS } from '../config/channels.js';
import { query } from '../db/pool.js';
import { logger } from '../lib/logger.js';
import { enqueueReadyProducts } from '../queues/publish-queue.js';
import { brokenFormatProductIds } from './broken-format.service.js';

/**
 * CTE mínima de `catalog_display` (variante de exibição por produto) — o
 * checklist de completude (`completenessOkSql`) referencia `dv.price`,
 * `dv.ean` e `dv.ean_status`, exatamente como a listagem do catálogo.
 */
const DISPLAY_VARIANT_CTE = `WITH dv AS (
  SELECT DISTINCT ON (pv.master_product_id) pv.master_product_id, pv.price, pv.ean, pv.ean_status
  FROM product_variants pv
  JOIN master_products base ON base.id = pv.master_product_id
  WHERE base.catalog_status = 'active' AND base.archived_at IS NULL
  ORDER BY pv.master_product_id, pv.is_default DESC,
           (COALESCE(pv.price, 0) > 0) DESC, pv.updated_at DESC NULLS LAST, pv.erp_sku ASC
)`;

const CHECKLIST_OK = completenessOkSql(ACTIVE_CATALOG_CHANNELS);

/**
 * Piloto de 48h: seleciona os 10 SKUs mais prontos (checklist HUB 100% e
 * CRE > 70 em algum canal), grava a LIVE_PUBLISH_ALLOWLIST e liga
 * ENABLE_LIVE_PUBLISHING no .env e no process.env (o worker lê a cada job,
 * então o efeito é imediato e sobrevive a restart).
 */

export interface GoLiveStatus {
  catalog: { totalActive: number; avgCompleteness: number; ready100: number };
  ai: { backlog: number; pendingSuggestions: number; progressPct: number };
  saneamento: { openDuplicates: number; pendingFragile: number };
  kitsRemaining: number;
  warehousesUnclassified: number;
  livePublishing: boolean;
  pilot: { active: boolean; startedAt: string | null; skus: string[] };
  gates: { backlogOk: boolean; saneamentoOk: boolean; warehousesOk: boolean };
  canStartPilot: boolean;
  /** SKUs elegíveis (checklist 100% + CRE > 70) contra a meta de 10 do piloto. */
  expansion: { eligible: number; newEligible: number; target: number };
}

export const PILOT_TARGET_SKUS = 10;

let envFileOverride: string | null = null;

/** Apenas para testes — aponta a gravação de flag para um .env isolado. */
export function setPilotEnvFileForTests(file: string | null): void {
  envFileOverride = file;
}

function envFilePath(): string {
  if (envFileOverride) return envFileOverride;
  if (process.env.HUB_ENV_FILE) return process.env.HUB_ENV_FILE;
  return path.resolve(process.cwd(), '.env');
}

function persistEnvVar(key: string, value: string): void {
  process.env[key] = value;
  const file = envFilePath();
  try {
    const lines = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split(/\r?\n/) : [];
    const line = `${key}=${value}`;
    const index = lines.findIndex((l) => l.startsWith(`${key}=`));
    if (index >= 0) lines[index] = line;
    else lines.push(line);
    fs.writeFileSync(file, lines.join('\n').replace(/\n{3,}/g, '\n\n'));
    logger.info('Variável persistida no .env', { key, value });
  } catch (error) {
    // A flag em process.env já vale para o worker; o .env é persistência pós-restart.
    logger.warn('Flag aplicada em runtime, mas não foi possível gravar no .env', {
      key,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

export async function getGoLiveStatus(): Promise<GoLiveStatus> {
  const [catalog, suggestions, saneamento, kits, warehouses, pilot, eligible] = await Promise.all([
    query<{ total: number; avg: string | null; ready: number }>(
      `${DISPLAY_VARIANT_CTE}
       SELECT count(*)::int AS total,
              avg((${CHECKLIST_OK}::numeric) * 100 / 9)::text AS avg,
              sum(CASE WHEN (${CHECKLIST_OK}) = 9 THEN 1 ELSE 0 END)::int AS ready
       FROM master_products mp
       JOIN dv ON dv.master_product_id = mp.id
       WHERE mp.catalog_status = 'active' AND mp.archived_at IS NULL`
    ),
    query<{ missing: number; pending: number }>(
      `SELECT sum(CASE WHEN (mp.ncm IS NULL OR trim(mp.ncm) = '' OR mp.description IS NULL OR trim(mp.description) = '')
                       AND s.product_id IS NULL THEN 1 ELSE 0 END)::int AS missing,
              (SELECT count(*) FROM ai_enrichment_suggestions sp
               WHERE sp.status = 'pending' AND NOT (sp.product_id::text = ANY($1::text[])))::int AS pending
       FROM master_products mp
       LEFT JOIN ai_enrichment_suggestions s
         ON s.product_id = mp.id AND s.status = 'pending'
       WHERE mp.catalog_status = 'active' AND mp.archived_at IS NULL`,
      [await brokenFormatProductIds()]
    ),
    query<{ duplicates: number; fragile: number }>(
      `SELECT (SELECT count(*) FROM duplicate_alerts a
                JOIN master_products mp ON mp.id = a.product_id
                WHERE a.status = 'open' AND a.conflict_type IN ('erp_sku', 'erp_ean')
                  AND mp.archived_at IS NULL)::int AS duplicates,
              (SELECT count(*) FROM catalog_fragile_candidates c
                JOIN master_products mp ON mp.id = c.product_id
                WHERE c.status = 'pending' AND mp.archived_at IS NULL)::int AS fragile`
    ),
    query<{ c: number }>(
      `SELECT count(*)::int AS c FROM master_products
       WHERE catalog_status = 'active' AND archived_at IS NULL
         AND name ILIKE '%kit%' AND last_bling_snapshot->>'formato' IN ('S', 'V')`
    ),
    query<{ c: number }>(
      `SELECT count(*)::int AS c FROM stock_warehouses WHERE role = 'unclassified'`
    ),
    query<{ id: string; started_at: Date | string; skus: unknown }>(
      `SELECT id::text, started_at, skus FROM pilot_runs WHERE status = 'active' ORDER BY started_at DESC LIMIT 1`
    ),
    selectPilotSkus(PILOT_TARGET_SKUS),
  ]);

  const totalActive = catalog.rows[0]?.total ?? 0;
  const missing = suggestions.rows[0]?.missing ?? 0;
  const pending = suggestions.rows[0]?.pending ?? 0;
  const backlog = missing + pending;
  const progressPct = totalActive === 0 ? 100 : Math.max(0, Math.round(((totalActive - backlog) / totalActive) * 100));
  const openDuplicates = saneamento.rows[0]?.duplicates ?? 0;
  const pendingFragile = saneamento.rows[0]?.fragile ?? 0;
  const unclassified = warehouses.rows[0]?.c ?? 0;
  const activeRun = pilot.rows[0];
  const pilotSkus = Array.isArray(activeRun?.skus) ? (activeRun.skus as string[]) : [];
  const currentSkus = new Set(pilotSkus);

  const gates = {
    backlogOk: totalActive === 0 ? true : backlog / totalActive <= 0.1,
    saneamentoOk: openDuplicates === 0 && pendingFragile === 0,
    warehousesOk: unclassified === 0,
  };

  return {
    catalog: {
      totalActive,
      avgCompleteness: Math.round(Number(catalog.rows[0]?.avg ?? 0)),
      ready100: catalog.rows[0]?.ready ?? 0,
    },
    ai: { backlog, pendingSuggestions: pending, progressPct },
    saneamento: { openDuplicates, pendingFragile },
    kitsRemaining: kits.rows[0]?.c ?? 0,
    warehousesUnclassified: unclassified,
    livePublishing: process.env.ENABLE_LIVE_PUBLISHING === 'true',
    pilot: {
      active: Boolean(activeRun),
      startedAt: activeRun ? new Date(activeRun.started_at).toISOString() : null,
      skus: pilotSkus,
    },
    gates,
    canStartPilot: gates.backlogOk && gates.saneamentoOk && gates.warehousesOk && !activeRun,
    expansion: {
      eligible: eligible.length,
      newEligible: eligible.filter((row) => !currentSkus.has(row.erp_sku)).length,
      target: PILOT_TARGET_SKUS,
    },
  };
}

export interface PilotSku {
  id: string;
  erp_sku: string;
  name: string | null;
  cre: number;
}

/** Top SKUs para o piloto: checklist HUB 100% e melhor CRE de canal > 70. */
export async function selectPilotSkus(limit = 10, minCre = 70): Promise<PilotSku[]> {
  const rows = await query<{ id: string; erp_sku: string; name: string | null; cre: number }>(
    `${DISPLAY_VARIANT_CTE}
     SELECT mp.id::text AS id, mp.erp_sku, mp.name, sc.cre::int AS cre
     FROM master_products mp
     JOIN dv ON dv.master_product_id = mp.id
     JOIN (
       SELECT v.master_product_id,
              max(CASE WHEN s.score_ml >= s.score_ns THEN s.score_ml ELSE s.score_ns END) AS cre
       FROM product_variants v
       JOIN channel_readiness_scores s ON s.variant_id = v.id
       GROUP BY v.master_product_id
     ) sc ON sc.master_product_id = mp.id
     WHERE mp.catalog_status = 'active' AND mp.archived_at IS NULL
       AND (${CHECKLIST_OK}) = 9
       AND trim(coalesce(mp.erp_sku, '')) <> ''
       AND sc.cre > $2
     ORDER BY sc.cre DESC, mp.erp_sku
     LIMIT $1`,
    [Math.max(1, Math.floor(limit)), Math.max(0, Math.floor(minCre))]
  );
  return rows.rows;
}

export class PilotError extends Error {
  constructor(
    message: string,
    readonly code: 'gates_not_met' | 'no_skus' | 'already_running' | 'not_running'
  ) {
    super(message);
  }
}

export interface StartPilotOptions {
  /** Máximo de SKUs no piloto (1–10). Default 10. */
  limit?: number;
  /** Ignora os gates de backlog/saneamento/depósitos — decisão explícita do operador. */
  force?: boolean;
}

export interface PilotEnqueueResult {
  queued: number;
  skipped: Array<{ id: string; sku: string; reason: string }>;
}

export async function startPilot(
  startedBy: string | null,
  options: StartPilotOptions = {}
): Promise<{ skus: string[]; startedAt: string; publish: PilotEnqueueResult }> {
  const limit = Math.max(1, Math.min(10, Math.floor(options.limit ?? 10)));
  const status = await getGoLiveStatus();
  if (status.pilot.active) {
    throw new PilotError('Já existe um piloto em andamento.', 'already_running');
  }
  const blockers = [
    !status.gates.backlogOk && 'backlog de IA acima de 10%',
    !status.gates.saneamentoOk && 'saneamento com pendências',
    !status.gates.warehousesOk && 'depósitos não classificados',
  ].filter(Boolean);
  if (blockers.length > 0 && !options.force) {
    throw new PilotError(`Pré-requisitos do piloto não atendidos: ${blockers.join(', ')}.`, 'gates_not_met');
  }
  if (blockers.length > 0) {
    logger.warn('Piloto iniciado com force: gates ignorados', { blockers, startedBy });
  }

  const selected = await selectPilotSkus(limit);
  const skus = selected.map((row) => row.erp_sku);
  if (skus.length === 0) {
    throw new PilotError('Nenhum SKU com checklist 100% e CRE > 70 encontrado para o piloto.', 'no_skus');
  }

  persistEnvVar('LIVE_PUBLISH_ALLOWLIST', skus.join(','));
  persistEnvVar('ENABLE_LIVE_PUBLISHING', 'true');

  const run = await query<{ started_at: Date | string }>(
    `INSERT INTO pilot_runs (skus, started_by) VALUES ($1::jsonb, $2) RETURNING started_at`,
    [JSON.stringify(skus), startedBy]
  );

  // Piloto auto-contido: iniciar = enfileirar na publish_queue (dedup por produto+canal aberto).
  // Falha de configuração do canal não derruba o piloto já registrado — vira skipped reportado.
  const publish = await enqueuePilotSkus(selected.map((row) => ({ id: row.id, sku: row.erp_sku })));
  logger.info('Piloto de 48h iniciado', { skus, startedBy, queued: publish.queued, skipped: publish.skipped.length });
  return {
    skus,
    startedAt: new Date(run.rows[0].started_at).toISOString(),
    publish,
  };
}

async function enqueuePilotSkus(items: Array<{ id: string; sku: string }>): Promise<PilotEnqueueResult> {
  try {
    const result = await enqueueReadyProducts(items.map((item) => item.id), 'nuvemshop');
    return { queued: result.queued.length, skipped: result.skipped };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    logger.warn('Enfileiramento dos SKUs do piloto falhou', { error: message, stack: error instanceof Error ? error.stack : undefined });
    return { queued: 0, skipped: items.map((item) => ({ ...item, reason: message })) };
  }
}

/**
 * Expande a allowlist do piloto em andamento: une os SKUs atuais aos top-10
 * elegíveis (checklist 100% + CRE > minCre, default 70). Não desliga nada — só amplia.
 */
export async function expandPilot(
  limit = 10,
  minCre = 70
): Promise<{ skus: string[]; added: string[]; publish: PilotEnqueueResult }> {
  const status = await getGoLiveStatus();
  if (!status.pilot.active) {
    throw new PilotError('Nenhum piloto em andamento para expandir.', 'not_running');
  }
  const current = new Set(status.pilot.skus);
  const candidates = await selectPilotSkus(Math.max(1, Math.min(50, Math.floor(limit))), minCre);
  const added = candidates.filter((row) => !current.has(row.erp_sku));
  if (added.length === 0) {
    throw new PilotError(`Nenhum SKU novo elegível (checklist 100% + CRE > ${minCre}) para expandir.`, 'no_skus');
  }
  const merged = [...current, ...added.map((row) => row.erp_sku)];
  persistEnvVar('LIVE_PUBLISH_ALLOWLIST', merged.join(','));
  await query(`UPDATE pilot_runs SET skus = $1::jsonb WHERE status = 'active'`, [JSON.stringify(merged)]);

  // Expandir também enfileira os novos SKUs (dedup protege contra reenvio).
  const publish = await enqueuePilotSkus(added.map((row) => ({ id: row.id, sku: row.erp_sku })));
  logger.info('Piloto expandido', { added: added.map((row) => row.erp_sku), total: merged.length, queued: publish.queued });
  return {
    skus: merged,
    added: added.map((row) => row.erp_sku),
    publish,
  };
}

export async function stopPilot(): Promise<{ stopped: boolean }> {
  persistEnvVar('ENABLE_LIVE_PUBLISHING', 'false');
  const result = await query(
    `UPDATE pilot_runs SET status = 'stopped', stopped_at = now() WHERE status = 'active'`
  );
  logger.info('Piloto encerrado', { runs: result.rowCount ?? 0 });
  return { stopped: (result.rowCount ?? 0) > 0 };
}
