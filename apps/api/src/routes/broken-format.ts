import { NextFunction, Request, Response, Router } from 'express';
import { z } from 'zod';
import { requireRole } from '../auth/middleware.js';
import {
  brokenCounts,
  brokenFormatProducts,
  CleanupAction,
  enqueueBrokenFormatCleanup,
  getCleanupStatus,
  listBrokenFormatProducts,
} from '../services/broken-format.service.js';

/** Aba "Cadastro Quebrado no Bling": listagem e exclusão/inativação em massa. */
export const brokenFormatRouter = Router();
const admin = requireRole('admin');
const reader = requireRole('admin', 'operator');

const PAGE_SIZES = [50, 100, 200];

brokenFormatRouter.get('/api/admin/catalog/broken-format-products', reader, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const requested = Math.floor(Number(req.query.pageSize));
    const pageSize = PAGE_SIZES.includes(requested) ? requested : 50;
    const page = Math.max(1, Math.floor(Number(req.query.page)) || 1);
    // idsOnly: "selecionar todos" da aba — só os que ainda pedem ação (ativos no Bling).
    if (String(req.query.idsOnly) === 'true') {
      const map = await brokenFormatProducts();
      res.json({ ids: [...map.keys()], counts: brokenCounts(map) });
      return;
    }
    res.json(await listBrokenFormatProducts({ page, pageSize }));
  } catch (error) {
    next(error);
  }
});

const batchBody = z.object({ ids: z.array(z.string().uuid()).min(1).max(5_000) });

function cleanupRoute(action: CleanupAction) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    try {
      const body = batchBody.safeParse(req.body ?? {});
      if (!body.success) {
        res.status(400).json({ error: 'invalid_payload', message: 'Envie de 1 a 5.000 ids de produto (uuid).' });
        return;
      }
      res.status(202).json(await enqueueBrokenFormatCleanup(action, body.data.ids, req.user?.id ?? null));
    } catch (error) {
      next(error);
    }
  };
}

/** DELETE no Bling; 4xx (pedidos/NF vinculados) → inativa automaticamente. */
brokenFormatRouter.post('/api/admin/catalog/broken-format/delete-batch', admin, cleanupRoute('delete'));
/** PATCH /produtos/{id}/situacoes { situacao: 'I' } — reversível no Bling. */
brokenFormatRouter.post('/api/admin/catalog/broken-format/inactivate-batch', admin, cleanupRoute('inactivate'));

brokenFormatRouter.get('/api/admin/catalog/broken-format/status', reader, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const status = await getCleanupStatus(req.query.batchId ? String(req.query.batchId) : undefined);
    if (!status) {
      res.status(404).json({ error: 'not_found', message: 'Nenhum lote encontrado.' });
      return;
    }
    res.json(status);
  } catch (error) {
    next(error);
  }
});
