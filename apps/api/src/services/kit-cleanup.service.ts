import { activeErpConnector } from '../connectors/strategy/factory.js';
import { ErpConnector } from '../connectors/strategy/types.js';
import { query } from '../db/pool.js';
import { logger } from '../lib/logger.js';

/**
 * Limpeza de kits fora de padrão: tenta DELETE no Bling e, se o ERP bloquear
 * por vínculos (pedidos/NF), inativa via PATCH /produtos/{id}/situacoes.
 * Toda chamada passa pelo limitador global do conector (máx 3 req/s).
 * Localmente só arquiva (`archived_at`) — nada é apagado do banco.
 */

export interface KitCleanupItem {
  erpId: string;
  name: string | null;
  outcome: 'deleted' | 'inactivated' | 'error' | 'pending';
  detail?: string;
}

export interface KitCleanupReport {
  dryRun: boolean;
  total: number;
  deleted: number;
  inactivated: number;
  errors: number;
  items: KitCleanupItem[];
}

interface KitRow {
  id: string;
  erp_id: string;
  name: string | null;
}

/** Produtos ativos cujo nome contém "kit" (case-insensitive), com erp_id válido. */
export async function selectKitProducts(limit = 50): Promise<KitRow[]> {
  const rows = await query<KitRow>(
    `SELECT id::text AS id, erp_id, name
     FROM master_products
     WHERE catalog_status = 'active' AND archived_at IS NULL
       AND trim(erp_id) <> '' AND name ILIKE '%kit%'
     ORDER BY erp_id
     LIMIT $1`,
    [Math.max(1, Math.floor(limit))]
  );
  return rows.rows;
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
    deleted: 0,
    inactivated: 0,
    errors: 0,
    items: [],
  };
  if (dryRun) {
    report.items = kits.map((kit) => ({ erpId: kit.erp_id, name: kit.name, outcome: 'pending' }));
    return report;
  }

  const connector = options.connector ?? activeErpConnector();
  if (!connector.deleteProduct || !connector.inactivateProduct) {
    throw new Error('Conector de ERP não suporta exclusão/inativação de cadastro.');
  }

  for (const kit of kits) {
    const item: KitCleanupItem = { erpId: kit.erp_id, name: kit.name, outcome: 'pending' };
    try {
      const res = await connector.deleteProduct(kit.erp_id);
      if (res.status >= 200 && res.status < 300) {
        item.outcome = 'deleted';
        report.deleted += 1;
        logger.info(`Kit excluído: ${kit.erp_id} - ${kit.name ?? ''}`);
      } else {
        // O ERP bloqueou (vínculos com pedidos/NF) — inativa em vez de apagar.
        await connector.inactivateProduct(kit.erp_id);
        item.outcome = 'inactivated';
        item.detail = `delete bloqueado (${res.status})`;
        report.inactivated += 1;
        logger.info(`Kit inativado: ${kit.erp_id} - ${kit.name ?? ''}`);
      }
    } catch (error) {
      item.outcome = 'error';
      item.detail = error instanceof Error ? error.message : String(error);
      report.errors += 1;
      logger.error('Falha na limpeza de kit', { erpId: kit.erp_id, error: item.detail });
    }

    if (item.outcome !== 'error') {
      await query(`UPDATE master_products SET archived_at = now() WHERE id = $1`, [kit.id]);
    }
    report.items.push(item);
  }
  return report;
}
