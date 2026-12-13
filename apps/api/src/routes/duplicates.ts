import { NextFunction, Request, Response, Router } from 'express';
import { z } from 'zod';
import { requireRole } from '../auth/middleware.js';
import { duplicateConflictLabel, DuplicateConflictType } from '../services/duplicate-detector.service.js';
import { query } from '../db/pool.js';

export const duplicatesRouter = Router();
const reader = requireRole('admin', 'operator');
const writer = requireRole('admin', 'operator');

const batchDismissSchema = z.object({ ids: z.array(z.string().uuid()).min(1).max(500) });
const batchMergeSchema = z.object({
  pairs: z
    .array(z.object({ alertId: z.string().uuid(), archiveProductId: z.string().uuid() }))
    .min(1)
    .max(500),
});

/**
 * "Confirmar que são Diferentes" em lote: fecha cada alerta e seu espelho.
 * Nenhum produto é arquivado e o ERP não é tocado.
 */
duplicatesRouter.post('/api/duplicates/dismiss-batch', writer, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const parsed = batchDismissSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'invalid_payload' });
      return;
    }
    let dismissed = 0;
    for (const id of parsed.data.ids) {
      const alert = await query<{ product_id: string; external_id: string }>(
        `SELECT product_id, external_id FROM duplicate_alerts
         WHERE id = $1 AND status = 'open' AND conflict_type <> 'marketplace'`,
        [id]
      );
      const row = alert.rows[0];
      if (!row) continue;
      const other = await query<{ id: string }>(
        `SELECT id FROM master_products WHERE erp_id = $1 LIMIT 1`,
        [row.external_id]
      );
      const updated = await query(
        `UPDATE duplicate_alerts SET status = 'resolved', resolved_at = now()
         WHERE status = 'open' AND conflict_type <> 'marketplace'
           AND (product_id = $1 OR product_id = $2)`,
        [row.product_id, other.rows[0]?.id ?? row.product_id]
      );
      if ((updated.rowCount ?? 0) > 0) dismissed += 1;
    }
    res.status(200).json({ dismissed });
  } catch (error) {
    next(error);
  }
});

/**
 * "Limpar Todos os Diferentes da IA": resolve em uma única chamada todos os
 * alertas abertos que a IA marcou como produtos diferentes (par inteiro,
 * porque o veredito fica gravado nos dois lados do espelho).
 */
duplicatesRouter.post('/api/duplicates/dismiss-different', writer, async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const updated = await query(
      `UPDATE duplicate_alerts SET status = 'resolved', resolved_at = now()
       WHERE status = 'open' AND conflict_type <> 'marketplace' AND ai_verdict = 'different'`
    );
    res.status(200).json({ resolved: updated.rowCount ?? 0 });
  } catch (error) {
    next(error);
  }
});

/**
 * "Mesclar e Arquivar" em lote. Trava de segurança: só pares que a IA
 * confirmou como o mesmo produto podem ser arquivados por aqui — veredito
 * 'different' ou ausente faz o par ser pulado. ERP nunca é tocado nesta rota.
 */
duplicatesRouter.post('/api/duplicates/merge-batch', writer, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const parsed = batchMergeSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'invalid_payload' });
      return;
    }
    let merged = 0;
    let skipped = 0;
    for (const pair of parsed.data.pairs) {
      const alert = await query<{
        product_id: string;
        external_id: string;
        ai_verdict: string | null;
      }>(
        `SELECT product_id, external_id, ai_verdict FROM duplicate_alerts
         WHERE id = $1 AND status = 'open' AND conflict_type <> 'marketplace'`,
        [pair.alertId]
      );
      const row = alert.rows[0];
      if (!row || row.ai_verdict !== 'same_product') {
        skipped += 1;
        continue;
      }
      const other = await query<{ id: string }>(
        `SELECT id FROM master_products WHERE erp_id = $1 LIMIT 1`,
        [row.external_id]
      );
      const otherId = other.rows[0]?.id ?? null;
      if (pair.archiveProductId !== row.product_id && pair.archiveProductId !== otherId) {
        skipped += 1;
        continue;
      }
      const masterId = pair.archiveProductId === row.product_id ? otherId : row.product_id;
      await query(
        `UPDATE master_products SET archived_at = COALESCE(archived_at, now()), updated_at = now()
         WHERE id = $1`,
        [pair.archiveProductId]
      );
      await query(
        `UPDATE duplicate_alerts SET status = 'merged', resolved_at = now()
         WHERE status = 'open' AND conflict_type <> 'marketplace' AND product_id = $1`,
        [pair.archiveProductId]
      );
      await query(
        `UPDATE catalog_fragile_candidates SET status = 'archived', reviewed_at = now()
         WHERE product_id = $1 AND status = 'pending'`,
        [pair.archiveProductId]
      );
      if (masterId) {
        await query(
          `UPDATE duplicate_alerts SET status = 'resolved', resolved_at = now()
           WHERE status = 'open' AND conflict_type <> 'marketplace' AND product_id = $1`,
          [masterId]
        );
      }
      merged += 1;
    }
    res.status(200).json({ merged, skipped });
  } catch (error) {
    next(error);
  }
});

const resolveSchema = z.object({
  action: z.enum(['link', 'archive', 'dismiss']),
  /** "Mesclar e Arquivar": produto a arquivar (o duplicado). Default: o do alerta. */
  archiveProductId: z.string().uuid().optional(),
  /** Inativa o cadastro no ERP também — só admin, desligado por padrão. */
  inactivateInErp: z.boolean().optional().default(false),
});

duplicatesRouter.get('/api/duplicates', reader, async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const found = await query<{
      id: string;
      product_id: string;
      erp_sku: string | null;
      name: string | null;
      conflict_type: DuplicateConflictType;
      marketplace: string | null;
      external_id: string;
    }>(
      `SELECT a.id, a.product_id, mp.erp_sku, mp.name, a.conflict_type, a.marketplace, a.external_id
       FROM duplicate_alerts a
       INNER JOIN master_products mp ON mp.id = a.product_id
       WHERE a.status = 'open'
       ORDER BY a.created_at DESC
       LIMIT 200`
    );
    const items = found.rows.map((row) => ({
      id: row.id,
      productId: row.product_id,
      sku: row.erp_sku && row.erp_sku.trim() !== '' ? row.erp_sku : 'Sem SKU',
      name: row.name ?? 'Sem nome',
      conflictType: row.conflict_type,
      marketplace: row.marketplace,
      externalId: row.external_id,
      label: duplicateConflictLabel({
        conflictType: row.conflict_type,
        marketplace: row.marketplace,
        externalId: row.external_id,
      }),
    }));
    res.status(200).json({ total: items.length, items });
  } catch (error) {
    next(error);
  }
});

duplicatesRouter.post('/api/duplicates/:id/resolve', writer, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const parsed = resolveSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: 'invalid_payload' });
      return;
    }
    const alert = await query<{
      id: string;
      product_id: string;
      conflict_type: DuplicateConflictType;
      marketplace: string | null;
      external_id: string;
      status: string;
    }>(
      `SELECT id, product_id, conflict_type, marketplace, external_id, status
       FROM duplicate_alerts WHERE id = $1`,
      [req.params.id]
    );
    const row = alert.rows[0];
    if (!row || row.status !== 'open') {
      res.status(404).json({ error: 'not_found' });
      return;
    }
    if (parsed.data.action === 'dismiss') {
      // "Confirmar que são Diferentes": fecha o alerta e o espelho do par.
      // Nenhum produto é arquivado e o ERP não é tocado.
      const other = await query<{ id: string }>(
        `SELECT id FROM master_products WHERE erp_id = $1 LIMIT 1`,
        [row.external_id]
      );
      await query(
        `UPDATE duplicate_alerts SET status = 'resolved', resolved_at = now()
         WHERE status = 'open' AND conflict_type <> 'marketplace'
           AND (product_id = $1 OR product_id = $2)`,
        [row.product_id, other.rows[0]?.id ?? row.product_id]
      );
      res.status(200).json({ id: row.id, status: 'resolved', action: 'dismiss' });
      return;
    }
    if (parsed.data.action === 'link') {
      if (row.conflict_type !== 'marketplace' || !row.marketplace) {
        res.status(400).json({ error: 'link_requires_marketplace' });
        return;
      }
      await query(
        `INSERT INTO channel_listing_links (product_id, channel, listing_id, link_status)
         VALUES ($1, $2, $3, 'vinculado')
         ON CONFLICT (product_id, channel)
         DO UPDATE SET listing_id = EXCLUDED.listing_id, link_status = 'vinculado'`,
        [row.product_id, row.marketplace, row.external_id]
      );
    } else {
      if (row.conflict_type === 'marketplace') {
        res.status(400).json({ error: 'archive_requires_erp' });
        return;
      }
      if (parsed.data.inactivateInErp && !req.user?.roles?.includes('admin')) {
        res.status(403).json({ error: 'admin_required', message: 'Inativar no ERP exige perfil admin.' });
        return;
      }
      const archiveId = parsed.data.archiveProductId ?? row.product_id;
      if (parsed.data.inactivateInErp) {
        const target = await query<{ erp_id: string }>(
          `SELECT erp_id FROM master_products WHERE id = $1`, [archiveId]
        );
        if (target.rows[0]) {
          const { loadConnectors } = await import('../connectors/load.js');
          const { activeErpConnector } = await import('../connectors/strategy/factory.js');
          await loadConnectors();
          const erp = activeErpConnector();
          if (!erp.updateProductData) {
            res.status(501).json({ error: 'erp_readonly', message: 'O ERP ativo não aceita escrita de cadastro.' });
            return;
          }
          await erp.updateProductData(target.rows[0].erp_id, { status: 'I' });
        }
      }
      await query(
        `UPDATE master_products SET archived_at = COALESCE(archived_at, now()), updated_at = now() WHERE id = $1`,
        [archiveId]
      );
      // O produto arquivado sai como 'merged'; quem ficou (mestre) como 'resolved'.
      await query(
        `UPDATE duplicate_alerts SET status = 'merged', resolved_at = now()
         WHERE status = 'open' AND conflict_type <> 'marketplace' AND product_id = $1`,
        [archiveId]
      );
      const masterId = archiveId === row.product_id ? null : row.product_id;
      if (masterId) {
        await query(
          `UPDATE duplicate_alerts SET status = 'resolved', resolved_at = now()
           WHERE status = 'open' AND conflict_type <> 'marketplace' AND product_id = $1`,
          [masterId]
        );
      }
      res.status(200).json({ id: row.id, status: 'resolved', action: parsed.data.action });
      return;
    }
    await query(
      `UPDATE duplicate_alerts
       SET status = 'resolved', resolved_at = now()
       WHERE status = 'open' AND (id = $1 OR (product_id = $2 AND conflict_type <> 'marketplace'))`,
      [row.id, row.product_id]
    );
    res.status(200).json({ id: row.id, status: 'resolved', action: parsed.data.action });
  } catch (error) {
    next(error);
  }
});
