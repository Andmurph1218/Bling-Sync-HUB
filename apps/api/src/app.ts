import express, { Express, NextFunction, Request, Response } from 'express';
import cookieParser from 'cookie-parser';
import cors from 'cors';
import { healthRouter } from './routes/health.js';
import { authRouter } from './routes/auth.js';
import { webhooksRouter } from './routes/webhooks.js';
import { dashboardRouter } from './routes/dashboard.js';
import { catalogRouter } from './routes/catalog.js';
import { oauthRouter } from './routes/oauth.js';
import { integrationsRouter } from './routes/integrations.js';
import { adminSyncRouter } from './routes/admin-sync.js';
import { aiEnrichmentRouter } from './routes/ai-enrichment.js';
import { brokenFormatRouter } from './routes/broken-format.js';
import { publishQueueRouter } from './routes/publish-queue.js';
import { appCredentialsRouter } from './routes/app-credentials.js';
import { matchingRouter } from './routes/matching.js';
import { integrationCatalogRouter } from './routes/integration-catalog.js';
import { marketplaceAttributesRouter } from './routes/marketplace-attributes.js';
import { usersAdminRouter } from './routes/users-admin.js';
import { duplicatesRouter } from './routes/duplicates.js';
import { kitsRouter } from './routes/kits.js';
import { pilotRouter } from './routes/pilot.js';
import { reconciliationRouter } from './routes/reconciliation.js';
import { reportsRouter } from './routes/reports.js';
import { warehousesRouter } from './routes/warehouses.js';
import { mediaRouter } from './routes/media.js';
import { logger } from './lib/logger.js';
import { loadConnectors } from './connectors/load.js';

export function createApp(): Express {
  void loadConnectors();
  const app = express();

  app.disable('x-powered-by');
  app.use(
    cors({
      origin: true,
      credentials: true,
    })
  );
  app.use(cookieParser());

  // Rota de webhooks registrada antes do express.json() para ler o raw body intacto na validação HMAC
  app.use(webhooksRouter);

  app.use(express.json({ limit: '2mb' }));

  app.use(healthRouter);
  app.use(authRouter);
  app.use(dashboardRouter);
  app.use(catalogRouter);
  app.use(oauthRouter);
  app.use(integrationsRouter);
  app.use(adminSyncRouter);
  app.use(aiEnrichmentRouter);
  app.use(brokenFormatRouter);
  app.use(publishQueueRouter);
  app.use(appCredentialsRouter);
  app.use(matchingRouter);
  app.use(integrationCatalogRouter);
  app.use(marketplaceAttributesRouter);
  app.use(usersAdminRouter);
  app.use(duplicatesRouter);
  app.use(kitsRouter);
  app.use(pilotRouter);
  app.use(reconciliationRouter);
  app.use(reportsRouter);
  app.use(warehousesRouter);
  app.use(mediaRouter);

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const message = err instanceof Error ? err.message : 'Erro interno do servidor';
    logger.error('Erro não tratado na requisição HTTP', { error: message });
    res.status(500).json({
      error: 'internal_server_error',
      message,
    });
  });

  return app;
}
