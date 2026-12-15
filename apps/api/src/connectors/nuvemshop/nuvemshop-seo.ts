import { OAuthTokenManager } from '../oauth-token-manager.js';
import { ChannelSeo, SeoPushResult } from '../strategy/types.js';
import { NUVEMSHOP_FETCH_TIMEOUT_MS, resolveNuvemshopStoreId } from './nuvemshop-listing.js';
import { nuvemshopFetch } from './nuvemshop-http.js';

/**
 * SEO vive no HUB (camada PIM) e só vai para a Nuvemshop: o Bling v3 não tem
 * campo de SEO e o Mercado Livre também não. Limites da API 2025-03:
 * seo_title ≤ 70, seo_description ≤ 320, tags = string separada por vírgula,
 * handle = URL do produto. seo_title, seo_description e handle são objetos por
 * idioma na leitura real (`{ "pt": "..." }`), então o HUB envia no mesmo formato.
 */
export const NUVEMSHOP_SEO_TITLE_MAX = 70;
export const NUVEMSHOP_SEO_DESCRIPTION_MAX = 320;

/** Corta no último espaço antes do limite, sem deixar palavra pela metade. */
function clip(text: string, max: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= max) return clean;
  const cut = clean.slice(0, max);
  const space = cut.lastIndexOf(' ');
  return (space > max * 0.6 ? cut.slice(0, space) : cut).trim();
}

function slugify(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 120);
}

function parseKeywords(value: unknown): string[] {
  const list = typeof value === 'string'
    ? (value.trim().startsWith('{') || value.trim().startsWith('[')
        ? value.replace(/^[{[]|[}\]]$/g, '').split(',')
        : value.split(','))
    : Array.isArray(value) ? value : [];
  return list
    .map((item) => String(item).replace(/^"|"$/g, '').trim())
    .filter(Boolean);
}

/**
 * SEO do HUB → campos da Nuvemshop. Devolve `undefined` quando o produto não
 * tem SEO aprovado (meta description, palavras-chave ou slug): aí o draft omite
 * tudo, inclusive o título SEO derivado do nome.
 */
export function buildChannelSeo(product: {
  name: string | null;
  meta_description: string | null;
  keywords: unknown;
  seo_slug: string | null;
}): ChannelSeo | undefined {
  const description = product.meta_description?.trim() ? clip(product.meta_description, NUVEMSHOP_SEO_DESCRIPTION_MAX) : '';
  const tags = [...new Set(parseKeywords(product.keywords))].join(', ');
  const handle = product.seo_slug?.trim() ? slugify(product.seo_slug) : '';
  if (!description && !tags && !handle) return undefined;
  const title = product.name?.trim() ? clip(product.name, NUVEMSHOP_SEO_TITLE_MAX) : '';
  return {
    ...(title ? { title } : {}),
    ...(description ? { description } : {}),
    ...(tags ? { tags } : {}),
    ...(handle ? { handle } : {}),
  };
}

/** Campos de SEO no corpo do POST /products (criação): os quatro, incluindo handle. */
export function nuvemshopSeoCreateFields(seo: ChannelSeo | undefined): Record<string, unknown> {
  if (!seo) return {};
  return {
    ...(seo.title ? { seo_title: { pt: seo.title } } : {}),
    ...(seo.description ? { seo_description: { pt: seo.description } } : {}),
    ...(seo.tags ? { tags: seo.tags } : {}),
    ...(seo.handle ? { handle: { pt: seo.handle } } : {}),
  };
}

export class NuvemshopSeoError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = 'NuvemshopSeoError';
  }
}

/** Valor vazio na Nuvemshop: string em branco, null ou objeto por idioma sem texto. */
function isBlank(value: unknown): boolean {
  if (value === null || value === undefined) return true;
  if (typeof value === 'string') return value.trim() === '';
  if (typeof value === 'object') return Object.values(value as Record<string, unknown>).every(isBlank);
  return false;
}

async function auth(): Promise<{ base: string; headers: Record<string, string> }> {
  const storeId = await resolveNuvemshopStoreId();
  if (!storeId) throw new NuvemshopSeoError(401, 'Loja da Nuvemshop não configurada.');
  const stored = await new OAuthTokenManager().getToken('nuvemshop');
  if (!stored) throw new NuvemshopSeoError(401, 'Token da Nuvemshop ausente.');
  return {
    base: `https://api.nuvemshop.com.br/2025-03/${encodeURIComponent(storeId)}`,
    headers: {
      Authentication: `bearer ${stored.accessToken}`,
      'User-Agent': 'JH Sync Hub (catalogo@jhshopping.com.br)',
      Accept: 'application/json',
      'Content-Type': 'application/json',
    },
  };
}

/**
 * Anúncio já publicado: lê o produto na Nuvemshop e só preenche o que está
 * VAZIO lá (seo_title, seo_description, tags). Valor preenchido — inclusive
 * editado à mão pelo operador — é mantido. `handle` nunca é alterado aqui
 * (mudar a URL de produto publicado quebra links e posicionamento).
 * Sem campo vazio, nenhum PUT é feito. Rodar duas vezes não muda nada.
 */
export async function pushSeoToNuvemshop(listingId: string, seo: ChannelSeo): Promise<SeoPushResult> {
  const { base, headers } = await auth();
  const url = `${base}/products/${encodeURIComponent(listingId)}`;
  const current = await nuvemshopFetch(url, { headers, signal: AbortSignal.timeout(NUVEMSHOP_FETCH_TIMEOUT_MS) });
  if (current.status !== 200) {
    throw new NuvemshopSeoError(current.status, `Nuvemshop respondeu ${current.status} ao ler o anúncio ${listingId}.`);
  }
  const product = (await current.json().catch(() => ({}))) as Record<string, unknown>;

  const planned: Array<['seo_title' | 'seo_description' | 'tags', string | undefined]> = [
    ['seo_title', seo.title],
    ['seo_description', seo.description],
    ['tags', seo.tags],
  ];
  const body: Record<string, unknown> = {};
  const kept: SeoPushResult['kept'] = [];
  for (const [field, value] of planned) {
    if (!value) continue;
    if (isBlank(product[field])) body[field] = field === 'tags' ? value : { pt: value };
    else kept.push(field);
  }
  const sent = Object.keys(body);
  if (sent.length === 0) return { status: 'skipped', sent, kept };

  const response = await nuvemshopFetch(url, {
    method: 'PUT',
    headers,
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(NUVEMSHOP_FETCH_TIMEOUT_MS),
  });
  if (response.status !== 200) {
    const detail = await response.text().catch(() => '');
    throw new NuvemshopSeoError(response.status, `Nuvemshop respondeu ${response.status} ao gravar o SEO.${detail ? ` ${detail.slice(0, 200)}` : ''}`);
  }
  return { status: 'sent', sent, kept };
}
