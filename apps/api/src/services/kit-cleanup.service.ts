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
  erpSku: string | null;
  name: string | null;
  /** 'inactivate' = anúncio MLB (nunca deleta); 'delete' = tenta excluir, inativa se bloquear. */
  plannedAction: 'delete' | 'inactivate';
  outcome: 'deleted' | 'inactivated' | 'error' | 'pending';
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
}

/**
 * Kits fora de padrão: anúncios do Mercado Livre (erp_sku 'MLB*') com "kit" no
 * nome, ou nomes internos que começam com "(kit". MLB nunca é excluído no ERP —
 * deletar quebraria o histórico de vendas e a integração nativa.
 */
export async function selectKitProducts(limit = 50): Promise<KitRow[]> {
  const rows = await query<KitRow>(
    `SELECT id::text AS id, erp_id, erp_sku, name
     FROM master_products
     WHERE catalog_status = 'active' AND archived_at IS NULL
       AND trim(erp_id) <> ''
       AND ((upper(erp_sku) LIKE 'MLB%' AND name ILIKE '%kit%') OR name ILIKE '(kit%')
     ORDER BY erp_id
     LIMIT $1`,
    [Math.max(1, Math.floor(limit))]
  );
  return rows.rows;
}

function isMlbListing(kit: KitRow): boolean {
  return (kit.erp_sku ?? '').toUpperCase().startsWith('MLB');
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
      plannedAction: isMlbListing(kit) ? 'inactivate' : 'delete',
      outcome: 'pending',
    })),
  };
  report.plannedInactivate = report.items.filter((item) => item.plannedAction === 'inactivate').length;
  report.plannedDelete = report.total - report.plannedInactivate;
  if (dryRun) return report;

  const connector = options.connector ?? activeErpConnector();
  if (!connector.deleteProduct || !connector.inactivateProduct) {
    throw new Error('Conector de ERP não suporta exclusão/inativação de cadastro.');
  }

  let processed = 0;
  for (const [index, kit] of kits.entries()) {
    const item = report.items[index];
    try {
      if (item.plannedAction === 'inactivate') {
        // Anúncio MLB: só inativa — nunca DELETE (preserva histórico/integração ML).
        await connector.inactivateProduct(kit.erp_id);
        item.outcome = 'inactivated';
        report.inactivated += 1;
        logger.info(`Kit inativado: ${kit.erp_id} - ${kit.name ?? ''}`);
      } else {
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
    processed += 1;
    if (processed % 10 === 0 || processed === kits.length) {
      logger.info('Limpeza de kits: progresso', { processed, total: kits.length });
    }
  }
  return report;
}
