import { activeErpConnector } from '../connectors/strategy/factory.js';
import { ErpConnector } from '../connectors/strategy/types.js';
import { query } from '../db/pool.js';
import { logger } from '../lib/logger.js';

/**
 * Limpeza de kits fora de padrão: produtos com "kit" no nome cujo formato no
 * Bling é S/V (Simples/Variação) — deveriam ser 'E' (Estrutura/Composição),
 * o que causa divergência de estoque. A ação é sempre INATIVAR via
 * PATCH /produtos/{id}/situacoes — nada é excluído no ERP.
 * Toda chamada passa pelo limitador global do conector (máx 3 req/s).
 * Localmente só arquiva (`archived_at`) — nada é apagado do banco.
 */

export interface KitCleanupItem {
  erpId: string;
  erpSku: string | null;
  name: string | null;
  /** 'inactivate' = cadastro com formato incorreto (nunca deleta). */
  plannedAction: 'inactivate';
  formato: string | null;
  outcome: 'inactivated' | 'error' | 'pending';
  detail?: string;
}

export interface KitCleanupReport {
  dryRun: boolean;
  total: number;
  plannedDelete: number;
  plannedInactivate: number;
  deleted: number;
  inactivated: number;
  errors: number;
  items: KitCleanupItem[];
}

interface KitRow {
  id: string;
  erp_id: string;
  erp_sku: string | null;
  name: string | null;
  formato: string | null;
}

/**
 * Kits fora de padrão: "kit" como palavra isolada no nome (exclui marcas e
 * part numbers como "Eletrokit"/"Spl21kit") e formato no Bling 'S' ou 'V'
 * (Simples/Variação) em vez de 'E' (Estrutura). Kits reais (formato 'E') e
 * produtos sem snapshot de formato não entram na lista.
 */
/**
 * "kit" como palavra isolada ou seguida de dígito (Kit4, (kit100), kit8pçs) —
 * exclui marcas/part numbers (Eletrokit, Spl21kit, Makita) pois exige que o
 * caractere anterior não seja letra.
 */
const KIT_WORD = /(^|[^a-z0-9])kit([^a-z0-9]|$)|(^|[^a-z])kit\d/i;

export async function selectKitProducts(limit = 50): Promise<KitRow[]> {
  // O filtro de palavra é aplicado em JS: o volume é pequeno (centenas) e o
  // regex em JS é idêntico ao ~* do Postgres, além de funcionar no pg-mem.
  const rows = await query<KitRow>(
    `SELECT id::text AS id, erp_id, erp_sku, name,
            last_bling_snapshot->>'formato' AS formato
     FROM master_products
     WHERE catalog_status = 'active' AND archived_at IS NULL
       AND trim(erp_id) <> ''
       AND name ILIKE '%kit%'
       AND last_bling_snapshot->>'formato' IN ('S', 'V')
     ORDER BY erp_id
     LIMIT 5000`
  );
  return rows.rows.filter((row) => KIT_WORD.test(row.name ?? '')).slice(0, Math.max(1, Math.floor(limit)));
}

export async function cleanupKits(options: {
  dryRun?: boolean;
  limit?: number;
  connector?: ErpConnector;
}): Promise<KitCleanupReport> {
  const dryRun = options.dryRun === true;
  const kits = await selectKitProducts(options.limit ?? 50);
  const report: KitCleanupReport = {
    dryRun,
    total: kits.length,
    plannedDelete: 0,
    plannedInactivate: 0,
    deleted: 0,
    inactivated: 0,
    errors: 0,
    items: kits.map((kit) => ({
      erpId: kit.erp_id,
      erpSku: kit.erp_sku,
      name: kit.name,
      plannedAction: 'inactivate' as const,
      formato: kit.formato,
      outcome: 'pending' as const,
    })),
  };
  report.plannedInactivate = report.total;
  report.plannedDelete = 0;
  if (dryRun) return report;

  const connector = options.connector ?? activeErpConnector();
  if (!connector.inactivateProduct) {
    throw new Error('Conector de ERP não suporta inativação de cadastro.');
  }

  let processed = 0;
  for (const [index, kit] of kits.entries()) {
    const item = report.items[index];
    try {
      // Cadastro com formato incorreto (S/V): só inativa — nunca DELETE.
      await connector.inactivateProduct(kit.erp_id);
      item.outcome = 'inactivated';
      report.inactivated += 1;
      logger.info(`Kit inativado: ${kit.erp_id} - ${kit.name ?? ''}`);
    } catch (error) {
      item.outcome = 'error';
      item.detail = error instanceof Error ? error.message : String(error);
      report.errors += 1;
      logger.error('Falha na limpeza de kit', { erpId: kit.erp_id, error: item.detail });
    }

    if (item.outcome !== 'error') {
      await query(`UPDATE master_products SET archived_at = now() WHERE id = $1`, [kit.id]);
    }
    processed += 1;
    if (processed % 10 === 0 || processed === kits.length) {
      logger.info('Limpeza de kits: progresso', { processed, total: kits.length });
    }
  }
  return report;
}
