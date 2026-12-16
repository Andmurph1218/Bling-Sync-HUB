import { NextFunction, Request, Response, Router } from 'express';
import { requireRole } from '../auth/middleware.js';
import { expandPilot, getGoLiveStatus, PilotError, startPilot, stopPilot } from '../services/pilot.service.js';

export const pilotRouter = Router();
const reader = requireRole('admin', 'operator');
const admin = requireRole('admin');

/** GET /api/pilot/status — estado do checklist de Go-Live (leitura). */
pilotRouter.get('/api/pilot/status', reader, async (_req: Request, res: Response, next: NextFunction) => {
  try {
    res.status(200).json(await getGoLiveStatus());
  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/admin/pilot/start — seleciona os 10 SKUs mais prontos
 * (checklist 100% + CRE > 70), grava a allowlist e liga a publicação real.
 */
pilotRouter.post('/api/admin/pilot/start', admin, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const startedBy = (req as Request & { user?: { email?: string } }).user?.email ?? null;
    const body = (req.body ?? {}) as { limit?: unknown; force?: unknown };
    const limit = typeof body.limit === 'number' && Number.isFinite(body.limit) ? body.limit : undefined;
    const force = body.force === true;
    res.status(200).json(await startPilot(startedBy, { limit, force }));
  } catch (error) {
    if (error instanceof PilotError) {
      res.status(error.code === 'already_running' ? 409 : 422).json({ error: error.code, message: error.message });
      return;
    }
    next(error);
  }
});

/** POST /api/admin/pilot/expand — adiciona SKUs elegíveis à allowlist do piloto ativo. */
pilotRouter.post('/api/admin/pilot/expand', admin, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const body = (req.body ?? {}) as { limit?: unknown; minCre?: unknown };
    const limit = typeof body.limit === 'number' && Number.isFinite(body.limit) ? body.limit : undefined;
    const minCre = typeof body.minCre === 'number' && Number.isFinite(body.minCre) ? body.minCre : undefined;
    res.status(200).json(await expandPilot(limit, minCre));
  } catch (error) {
    if (error instanceof PilotError) {
      res.status(error.code === 'not_running' ? 409 : 422).json({ error: error.code, message: error.message });
      return;
    }
    next(error);
  }
});

/** POST /api/admin/pilot/stop — desliga a publicação real e fecha o piloto. */
pilotRouter.post('/api/admin/pilot/stop', admin, async (_req: Request, res: Response, next: NextFunction) => {
  try {
    res.status(200).json(await stopPilot());
  } catch (error) {
    next(error);
  }
});
