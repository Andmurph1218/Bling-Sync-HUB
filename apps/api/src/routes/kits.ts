import { NextFunction, Request, Response, Router } from 'express';
import { requireRole } from '../auth/middleware.js';
import { cleanupKits } from '../services/kit-cleanup.service.js';

export const kitsRouter = Router();
const admin = requireRole('admin');

/**
 * POST /api/admin/kits/cleanup?dry_run=true  { limit?: number }
 * Inativa produtos com "kit" no nome cujo formato no Bling é S/V (deveria ser
 * 'E' — Estrutura/Composição). Nunca deleta no ERP; local só arquiva.
 */
kitsRouter.post('/api/admin/kits/cleanup', admin, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const dryRun = req.query.dry_run === 'true';
    const requested = Number((req.body as { limit?: unknown } | undefined)?.limit ?? 50);
    const limit = Math.min(Math.max(1, Number.isFinite(requested) ? Math.floor(requested) : 50), 200);
    res.json(await cleanupKits({ dryRun, limit }));
  } catch (error) {
    next(error);
  }
});
