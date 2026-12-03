import crypto from 'node:crypto';
import { sharedRead } from '../lib/shared-work.js';
import path from 'node:path';
import dotenv from 'dotenv';
import { Router, Request, Response, NextFunction } from 'express';
import { query } from '../db/pool.js';
import { OAuthTokenManager } from '../connectors/oauth-token-manager.js';
import { loadConnectors } from '../connectors/load.js';
import { acquireErpRequestSlot, notifyErpRateLimitPenalty } from '../connectors/rate-limit-port.js';
import { nuvemshopFetch } from '../connectors/nuvemshop/nuvemshop-http.js';
import { getPublicBaseUrl as readPublicBaseUrl } from '../config/public-url.js';
import { loadAppCredentials } from '../connectors/app-credentials.js';

export const oauthRouter = Router();
const tokenManager = new OAuthTokenManager();

async function getBlingCredentials(): Promise<{ clientId: string; clientSecret: string } | null> {
  const stored = await loadAppCredentials('bling');
  if (!stored?.clientId || !stored.clientSecret) return null;
  return { clientId: stored.clientId, clientSecret: stored.clientSecret };
}

async function getNuvemshopCredentials(): Promise<{ clientId: string; clientSecret: string } | null> {
  const stored = await loadAppCredentials('nuvemshop');
  if (!stored?.clientId || !stored.clientSecret) return null;
  return { clientId: stored.clientId, clientSecret: stored.clientSecret };
}

async function getMlCredentials(): Promise<{ clientId: string; clientSecret: string; redirectUri: string } | null> {
  const stored = await loadAppCredentials('mercadolivre');
  if (!stored?.clientId || !stored.clientSecret) return null;
  return { clientId: stored.clientId, clientSecret: stored.clientSecret, redirectUri: stored.redirectUri };
}

export async function refreshMlTokenViaHttp(
  currentRefreshToken: string
): Promise<{
  accessToken: string;
  refreshToken: string | null;
  expiresInSeconds: number;
}> {
  const credentials = await getMlCredentials();
  if (!credentials) {
    throw new Error('Credenciais do Mercado Livre não cadastradas em Integrações.');
  }
  const { clientId, clientSecret } = credentials;

  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    client_id: clientId,
    client_secret: clientSecret,
    refresh_token: currentRefreshToken,
  });

  const response = await fetch('https://api.mercadolibre.com/oauth/token', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
    },
    body: body.toString(),
  });

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`Falha ao renovar token OAuth do Mercado Livre (${response.status}): ${errText}`);
  }

  const json = (await response.json()) as {
    access_token: string;
    refresh_token?: string;
    expires_in?: number;
  };

  return {
    accessToken: json.access_token,
    refreshToken: json.refresh_token ?? currentRefreshToken,
    expiresInSeconds: json.expires_in ?? 21_600,
  };
}

function getPublicBaseUrl(): string | null {
  dotenv.config({ path: path.resolve(process.cwd(), '.env'), override: true });
  dotenv.config({ path: path.resolve(process.cwd(), '../../.env'), override: true });
  return readPublicBaseUrl();
}

/**
 * Registra na Nuvemshop os webhooks de produto exigidos pelo WIG
 * (product/created, product/updated, product/deleted) apontando para PUBLIC_BASE_URL/webhooks/nuvemshop.
 */
export async function ensureNuvemshopProductWebhooks(
  storeId: string,
  accessToken: string
): Promise<Array<{ event: string; webhookId: string | number | null; status: number }>> {
  const base = getPublicBaseUrl();
  if (!base) {
    return [];
  }

  const webhookUrl = `${base}/webhooks/nuvemshop`;
  const events = ['product/created', 'product/updated', 'product/deleted'];
  const results: Array<{ event: string; webhookId: string | number | null; status: number }> = [];

  const listRes = await nuvemshopFetch(`https://api.nuvemshop.com.br/2025-03/${storeId}/webhooks`, {
    headers: {
      Authentication: `bearer ${accessToken}`,
      'User-Agent': 'JH Sync Hub (catalog sync)',
      Accept: 'application/json',
    },
  });
  const existing = listRes.ok
    ? ((await listRes.json()) as Array<{ id: number | string; url: string; event: string }>)
    : [];

  for (const event of events) {
    const already = existing.find((w) => w.url === webhookUrl && w.event === event);
    if (already) {
      results.push({ event, webhookId: already.id, status: 200 });
      continue;
    }
    const res = await nuvemshopFetch(`https://api.nuvemshop.com.br/2025-03/${storeId}/webhooks`, {
      method: 'POST',
      headers: {
        Authentication: `bearer ${accessToken}`,
        'User-Agent': 'JH Sync Hub (catalog sync)',
        'Content-Type': 'application/json',
        Accept: 'application/json',
      },
      body: JSON.stringify({ url: webhookUrl, event }),
    });
    let webhookId: string | number | null = null;
    try {
      const json = (await res.json()) as { id?: number | string };
      webhookId = json.id ?? null;
    } catch {
      webhookId = null;
    }
    results.push({ event, webhookId, status: res.status });
  }

  return results;
}

export async function refreshBlingTokenViaHttp(
  currentRefreshToken: string
): Promise<{
  accessToken: string;
  refreshToken: string | null;
  expiresInSeconds: number;
}> {
  const credentials = await getBlingCredentials();
  if (!credentials) {
    throw new Error('Credenciais do Bling não cadastradas em Integrações.');
  }
  const { clientId, clientSecret } = credentials;

  const basicAuth = Buffer.from(`${clientId}:${clientSecret}`, 'utf8').toString('base64');
  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: currentRefreshToken,
  });

  await acquireErpRequestSlot('critical');
  const response = await fetch('https://www.bling.com.br/Api/v3/oauth/token', {
    method: 'POST',
    headers: {
      Authorization: `Basic ${basicAuth}`,
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: 'application/json',
    },
    body: body.toString(),
  });

  if (!response.ok) {
    const errText = await response.text();
    throw new Error(`Falha ao renovar token OAuth do Bling (${response.status}): ${errText}`);
  }

  const json = (await response.json()) as {
    access_token: string;
    refresh_token?: string;
    expires_in?: number;
  };

  return {
    accessToken: json.access_token,
    refreshToken: json.refresh_token ?? currentRefreshToken,
    expiresInSeconds: json.expires_in ?? 21_600,
  };
}

/**
 * Busca automaticamente os depósitos (GET /depositos) e canais de venda/lojas (GET /canais-de-venda)
 * na API v3 do Bling usando o token salvo em oauth_tokens.
 */
export async function discoverBlingWarehousesAndStores(): Promise<{
  warehouses: Array<{
    id: string;
    descricao: string;
    situacao: number;
    padrao: boolean;
  }>;
  channels: Array<{
    id: string;
    descricao: string;
    tipo: string;
    situacao: number;
  }>;
}> {
  const accessToken = await tokenManager.getValidAccessToken(
    'bling',
    refreshBlingTokenViaHttp
  );

  const fetchBlingJson = async <T>(path: string): Promise<T> => sharedRead(`bling:discovery:${path}`, async () => {
    await loadConnectors();
    for (let attempt = 0; attempt < 4; attempt += 1) {
      await acquireErpRequestSlot();
      const res = await fetch(`https://api.bling.com.br/Api/v3${path}`, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          Accept: 'application/json',
        },
      });
      if (res.status === 429 && attempt < 3) {
        const retryAfterSec = Number(res.headers.get('retry-after') ?? '');
        const waitMs = Number.isFinite(retryAfterSec) && retryAfterSec > 0
          ? Math.min(60_000, Math.round(retryAfterSec * 1000))
          : 1000 * 2 ** attempt + Math.floor(Math.random() * 500);
        await notifyErpRateLimitPenalty(waitMs);
        await new Promise((resolve) => setTimeout(resolve, waitMs));
        continue;
      }
      if (!res.ok) {
        const text = await res.text();
        throw new Error(`Erro em GET ${path} (${res.status}): ${text}`);
      }
      return (await res.json()) as T;
    }
    throw new Error(`Limite de tentativas excedido em GET ${path}`);
  }, 60_000);

  const depositosRes = await fetchBlingJson<{
    data?: Array<{
      id: number | string;
      descricao: string;
      situacao: number;
      padrao: boolean;
    }>;
  }>('/depositos');

  let canaisData: Array<{
    id: number | string;
    descricao: string;
    tipo: string;
    situacao: number;
  }> = [];

  try {
    const canaisRes = await fetchBlingJson<{
      data?: Array<{
        id: number | string;
        descricao: string;
        tipo: string;
        situacao: number;
      }>;
    }>('/canais-venda');
    canaisData = canaisRes.data ?? [];
  } catch {
    try {
      const lojasRes = await fetchBlingJson<{
        data?: Array<{
          id: number | string;
          loja?: { id: number | string };
        }>;
      }>('/produtos/lojas?limite=20');
      const uniqueLojas = new Set<string>();
      for (const item of lojasRes.data ?? []) {
        if (item.loja?.id) uniqueLojas.add(String(item.loja.id));
      }
      canaisData = Array.from(uniqueLojas).map((id) => ({
        id,
        descricao: `Loja Bling ${id}`,
        tipo: 'loja_virtual',
        situacao: 1,
      }));
    } catch {
      canaisData = [];
    }
  }

  const warehouses = (depositosRes.data ?? []).map((d) => ({
    id: String(d.id),
    descricao: d.descricao,
    situacao: d.situacao,
    padrao: Boolean(d.padrao),
  }));

  const channels = canaisData.map((c) => ({
    id: String(c.id),
    descricao: c.descricao,
    tipo: c.tipo,
    situacao: c.situacao,
  }));

  // Registra depósitos novos como 'unclassified' (include_in_push = false) até decisão do admin (Seção 9.1 / 10.8)
  for (const w of warehouses) {
    await query(
      `INSERT INTO stock_warehouses (bling_warehouse_id, name, role, include_in_push)
       VALUES ($1, $2, 'unclassified', false)
       ON CONFLICT (bling_warehouse_id) DO UPDATE
         SET name = EXCLUDED.name`,
      [w.id, w.descricao]
    );
  }

  return { warehouses, channels };
}

/**
 * 1. Inicia o fluxo OAuth 2.0 redirecionando o navegador para o Bling.
 */
oauthRouter.get('/oauth/bling/authorize', async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const credentials = await getBlingCredentials();
    if (!credentials) {
      res.status(400).json({
        error: 'missing_bling_client_id',
        message: 'Cadastre o Client ID e o Client Secret do Bling em Integrações.',
      });
      return;
    }
    const { clientId } = credentials;
    const state = crypto.randomBytes(16).toString('hex');
    const redirectUri = (await loadAppCredentials('bling'))?.redirectUri;
    const authorizeUrl = `https://www.bling.com.br/Api/v3/oauth/authorize?response_type=code&client_id=${encodeURIComponent(
      clientId
    )}&state=${state}${redirectUri ? `&redirect_uri=${encodeURIComponent(redirectUri)}` : ''}`;
    res.redirect(authorizeUrl);
  } catch (error) {
    next(error);
  }
});

/**
 * 2. Callback OAuth 2.0 do Bling:
 * Troca o authorization_code pelo access_token e refresh_token, salva criptografado em oauth_tokens
 * e já executa a descoberta automática de depósitos (/depositos) e lojas (/canais-de-venda).
 */
oauthRouter.get(
  '/oauth/bling/callback',
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const code = typeof req.query.code === 'string' ? req.query.code : null;
      if (!code) {
        res.status(400).json({ error: 'missing_authorization_code' });
        return;
      }

      const credentials = await getBlingCredentials();
      if (!credentials) {
        res.status(400).json({
          error: 'missing_bling_credentials',
          message: 'Cadastre o Client ID e o Client Secret do Bling em Integrações.',
        });
        return;
      }
      const { clientId, clientSecret } = credentials;

      const basicAuth = Buffer.from(`${clientId}:${clientSecret}`, 'utf8').toString(
        'base64'
      );
      const body = new URLSearchParams({
        grant_type: 'authorization_code',
        code,
      });

      await acquireErpRequestSlot('critical');
      const tokenRes = await fetch('https://www.bling.com.br/Api/v3/oauth/token', {
        method: 'POST',
        headers: {
          Authorization: `Basic ${basicAuth}`,
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        body: body.toString(),
      });

      if (!tokenRes.ok) {
        const errText = await tokenRes.text();
        res.status(502).json({
          error: 'bling_token_exchange_failed',
          status: tokenRes.status,
          details: errText,
        });
        return;
      }

      const tokenJson = (await tokenRes.json()) as {
        access_token: string;
        refresh_token?: string;
        expires_in?: number;
      };

      const expiresAt = new Date(
        Date.now() + (tokenJson.expires_in ?? 21_600) * 1000
      );

      await tokenManager.upsertToken({
        provider: 'bling',
        accessToken: tokenJson.access_token,
        refreshToken: tokenJson.refresh_token ?? null,
        expiresAt,
      });

      const discovered = await discoverBlingWarehousesAndStores();

      res.status(200).json({
        status: 'bling_connected_and_discovered',
        tokenExpiresAt: expiresAt.toISOString(),
        discoveredWarehouses: discovered.warehouses,
        discoveredChannels: discovered.channels,
      });
    } catch (error) {
      next(error);
    }
  }
);

/**
 * Inicia o fluxo OAuth 2.0 do Mercado Livre redirecionando o navegador para o auth.mercadolivre.com.br.
 */
oauthRouter.get('/oauth/mercadolivre/authorize', async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const credentials = await getMlCredentials();
    if (!credentials) {
      res.status(400).json({
        error: 'missing_ml_client_id',
        message: 'Cadastre o Client ID e o Client Secret do Mercado Livre em Integrações.',
      });
      return;
    }
    const { clientId, redirectUri } = credentials;
    const authorizeUrl = `https://auth.mercadolivre.com.br/authorization?response_type=code&client_id=${encodeURIComponent(
      clientId
    )}&redirect_uri=${encodeURIComponent(redirectUri)}`;
    res.redirect(authorizeUrl);
  } catch (error) {
    next(error);
  }
});

/**
 * Callback OAuth 2.0 do Mercado Livre:
 * Troca o authorization_code (TG-...) pelo access_token em POST api.mercadolibre.com/oauth/token,
 * grava access_token + refresh_token criptografados em oauth_tokens (provider = 'mercadolivre')
 * e retorna o user_id (seller) conectado.
 */
oauthRouter.get(
  '/oauth/mercadolivre/callback',
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const code = typeof req.query.code === 'string' ? req.query.code : null;
      if (!code) {
        res.status(400).json({ error: 'missing_authorization_code' });
        return;
      }

      const credentials = await getMlCredentials();
      if (!credentials) {
        res.status(400).json({
          error: 'missing_ml_credentials',
          message: 'Cadastre o Client ID e o Client Secret do Mercado Livre em Integrações.',
        });
        return;
      }
      const { clientId, clientSecret, redirectUri } = credentials;

      const body = new URLSearchParams({
        grant_type: 'authorization_code',
        client_id: clientId,
        client_secret: clientSecret,
        code,
        redirect_uri: redirectUri,
      });

      const tokenRes = await fetch('https://api.mercadolibre.com/oauth/token', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        body: body.toString(),
      });

      if (!tokenRes.ok) {
        const errText = await tokenRes.text();
        res.status(502).json({
          error: 'ml_token_exchange_failed',
          status: tokenRes.status,
          details: errText,
        });
        return;
      }

      const tokenJson = (await tokenRes.json()) as {
        access_token: string;
        refresh_token?: string;
        expires_in?: number;
        user_id?: number | string;
        scope?: string;
      };

      const expiresAt = new Date(
        Date.now() + (tokenJson.expires_in ?? 21_600) * 1000
      );

      await tokenManager.upsertToken({
        provider: 'mercadolivre',
        accessToken: tokenJson.access_token,
        refreshToken: tokenJson.refresh_token ?? null,
        expiresAt,
      });

      res.status(200).json({
        status: 'mercadolivre_connected',
        sellerId: tokenJson.user_id != null ? String(tokenJson.user_id) : null,
        scope: tokenJson.scope ?? null,
        tokenExpiresAt: expiresAt.toISOString(),
      });
    } catch (error) {
      next(error);
    }
  }
);

/**
 * Callback OAuth 2.0 da Nuvemshop:
 * Troca o authorization_code pelo access_token em POST /apps/authorize/token,
 * grava o token criptografado em oauth_tokens (provider = 'nuvemshop', sem refresh token —
 * tokens da Nuvemshop não expiram) e registra os webhooks de produto no WIG quando
 * PUBLIC_BASE_URL estiver configurado.
 */
oauthRouter.get('/oauth/nuvemshop/authorize', async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const credentials = await getNuvemshopCredentials();
    if (!credentials) {
      res.status(400).json({
        error: 'missing_nuvemshop_credentials',
        message: 'Cadastre o Client ID e o Client Secret da Nuvemshop em Integrações.',
      });
      return;
    }
    res.status(400).json({
      error: 'nuvemshop_custom_app',
      message: 'Aplicativo sob medida não usa esta autorização. Cole o token de acesso em Integrações. O ID da loja não é o ID de um aplicativo.',
    });
  } catch (error) {
    next(error);
  }
});

oauthRouter.get(
  '/oauth/nuvemshop/callback',
  async (req: Request, res: Response, next: NextFunction) => {
    try {
      const code = typeof req.query.code === 'string' ? req.query.code : null;
      if (!code) {
        res.status(400).json({ error: 'missing_authorization_code' });
        return;
      }

      const credentials = await getNuvemshopCredentials();
      if (!credentials) {
        res.status(400).json({
          error: 'missing_nuvemshop_credentials',
          message: 'Cadastre o Client ID e o Client Secret da Nuvemshop em Integrações.',
        });
        return;
      }
      const { clientId, clientSecret } = credentials;

      const tokenRes = await fetch('https://www.nuvemshop.com.br/apps/authorize/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({
          client_id: clientId,
          client_secret: clientSecret,
          grant_type: 'authorization_code',
          code,
        }),
      });

      if (!tokenRes.ok) {
        const errText = await tokenRes.text();
        res.status(502).json({
          error: 'nuvemshop_token_exchange_failed',
          status: tokenRes.status,
          details: errText,
        });
        return;
      }

      const tokenJson = (await tokenRes.json()) as {
        access_token: string;
        token_type?: string;
        scope?: string;
        user_id?: number | string;
      };

      const storeId = tokenJson.user_id != null ? String(tokenJson.user_id) : null;
      // Nuvemshop access_token não expira e não tem refresh token (Seção 9.4)
      const expiresAt = new Date(Date.now() + 100 * 365 * 24 * 60 * 60 * 1000);

      await tokenManager.upsertToken({
        provider: 'nuvemshop',
        accessToken: tokenJson.access_token,
        refreshToken: null,
        expiresAt,
      });
      if (storeId) {
        const listing = await import('../connectors/nuvemshop/nuvemshop-listing.js');
        await listing.rememberNuvemshopStoreId(storeId);
      }

      const webhooks =
        storeId != null
          ? await ensureNuvemshopProductWebhooks(storeId, tokenJson.access_token)
          : [];

      const base = getPublicBaseUrl();
      if (base) {
        const done = new URL('/admin/integracoes', base);
        done.searchParams.set('nuvemshop', 'conectado');
        res.redirect(done.toString());
        return;
      }
      res.status(200).json({
        status: 'nuvemshop_connected',
        storeId,
        scope: tokenJson.scope ?? null,
        publicBaseUrl: base,
        webhooksRegistered: webhooks,
      });
    } catch (error) {
      next(error);
    }
  }
);

/**
 * 3. Endpoint para reexecutar a descoberta de depósitos e lojas a qualquer momento.
 */
oauthRouter.post(
  '/admin/bling/discover',
  async (_req: Request, res: Response, next: NextFunction) => {
    try {
      const discovered = await discoverBlingWarehousesAndStores();
      res.status(200).json({
        status: 'discovered',
        discoveredWarehouses: discovered.warehouses,
        discoveredChannels: discovered.channels,
      });
    } catch (error) {
      next(error);
    }
  }
);
