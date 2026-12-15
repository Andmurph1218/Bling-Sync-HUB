import { OAuthTokenManager } from '../oauth-token-manager.js';
import { ChannelSeo, SeoField, SeoFieldChange, SeoPushOptions, SeoPushResult } from '../strategy/types.js';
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

/** Texto do campo como a Nuvemshop devolve: string ou objeto por idioma (`pt` primeiro). */
export function seoText(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const first = record.pt ?? Object.values(record).find((item) => typeof item === 'string' && item.trim());
    return typeof first === 'string' ? first.trim() : '';
  }
  return '';
}

const TEMPLATE_TITLE_SUFFIX = /\s?\|\s?JHSHOPPING$/;
const TEMPLATE_TAG = /^[a-z0-9][a-z0-9-]*$/;

/**
 * SEO gerado pelo modelo automático antigo da loja — CONSERVADOR: só `true`
 * quando os três campos batem ao mesmo tempo com o padrão confirmado nos
 * anúncios reais (14/12/2026):
 * 1. `seo_title` = "<CÓDIGO> - <nome> | JHSHOPPING";
 * 2. `seo_description` começa com "Compre " e contém "código <CÓDIGO>";
 * 3. `tags` só tem termos minúsculos sem espaço (como o modelo gera) e um deles
 *    é o próprio <CÓDIGO>.
 * O <CÓDIGO> é o prefixo do título, não o SKU do HUB (são diferentes nos dados
 * reais). Qualquer desvio = tratado como edição manual e preservado.
 * Campo vazio nunca é template (é "vazio": preenche-se só ele).
 */
export function isTemplateSeo(current: { seo_title?: unknown; seo_description?: unknown; tags?: unknown }): boolean {
  const title = seoText(current.seo_title);
  const description = seoText(current.seo_description);
  const tags = seoText(current.tags);
  if (!title || !description || !tags) return false;
  if (!TEMPLATE_TITLE_SUFFIX.test(title)) return false;
  const separator = title.indexOf(' - ');
  if (separator <= 0) return false;
  const code = title.slice(0, separator).trim();
  if (!code || /\s/.test(code)) return false;
  if (!description.startsWith('Compre ')) return false;
  if (!description.toLowerCase().includes(` código ${code.toLowerCase()}`)) return false;
  const tokens = tags.split(',').map((token) => token.trim());
  if (tokens.some((token) => !TEMPLATE_TAG.test(token))) return false;
  return tokens.includes(code.toLowerCase()) || tokens.includes(slugify(code));
}

export type SeoState = 'template' | 'manual' | 'empty';

/** Estado do SEO no canal: algum campo vazio → 'empty'; senão template ou manual. */
export function classifySeo(current: { seo_title?: unknown; seo_description?: unknown; tags?: unknown }): SeoState {
  if (!seoText(current.seo_title) || !seoText(current.seo_description) || !seoText(current.tags)) return 'empty';
  return isTemplateSeo(current) ? 'template' : 'manual';
}

const SEO_FIELDS: SeoField[] = ['seo_title', 'seo_description', 'tags'];

function hubValue(seo: ChannelSeo, field: SeoField): string | undefined {
  return field === 'seo_title' ? seo.title : field === 'seo_description' ? seo.description : seo.tags;
}

function channelValue(field: SeoField, text: string): unknown {
  return field === 'tags' ? text : { pt: text };
}

/**
 * Mesmo valor no canal? A Nuvemshop reordena as tags em ordem alfabética ao
 * gravar, então tags são comparadas como conjunto (sem caixa nem espaços).
 */
export function sameSeoValue(field: SeoField, a: unknown, b: unknown): boolean {
  if (field !== 'tags') return seoText(a) === seoText(b);
  const normalize = (value: unknown) =>
    seoText(value).split(',').map((token) => token.trim().toLowerCase()).filter(Boolean).sort().join(',');
  return normalize(a) === normalize(b);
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

async function readListing(url: string, headers: Record<string, string>, listingId: string): Promise<Record<string, unknown>> {
  const response = await nuvemshopFetch(url, { headers, signal: AbortSignal.timeout(NUVEMSHOP_FETCH_TIMEOUT_MS) });
  if (response.status !== 200) {
    throw new NuvemshopSeoError(response.status, `Nuvemshop respondeu ${response.status} ao ler o anúncio ${listingId}.`);
  }
  return (await response.json().catch(() => ({}))) as Record<string, unknown>;
}

async function putSeo(url: string, headers: Record<string, string>, body: Record<string, unknown>): Promise<void> {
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
}

/**
 * Anúncio já publicado, modo seguro (regra da Opção 2):
 * - SEO do modelo automático (`isTemplateSeo`) → substituído pelo do HUB;
 * - campo vazio → preenchido (só ele);
 * - qualquer outro valor (edição manual) → preservado;
 * - `handle` NUNCA é enviado (mudar URL publicada quebra links e posicionamento).
 * `onBeforeWrite` recebe os valores anteriores antes do PUT (backup de rollback).
 * `dryRun` só lê e classifica. Sem mudança, não há PUT; rodar de novo não muda nada.
 */
export async function pushSeoToNuvemshop(
  listingId: string,
  seo: ChannelSeo,
  options: SeoPushOptions = {}
): Promise<SeoPushResult> {
  const { base, headers } = await auth();
  const url = `${base}/products/${encodeURIComponent(listingId)}`;
  const product = await readListing(url, headers, listingId);
  const current: Partial<Record<SeoField, string>> = {};
  for (const field of SEO_FIELDS) current[field] = seoText(product[field]);
  const state = classifySeo(product);

  const changes: SeoFieldChange[] = [];
  const kept: string[] = [];
  const planned: Partial<Record<SeoField, string>> = {};
  for (const field of SEO_FIELDS) {
    const next = hubValue(seo, field);
    const existing = current[field] ?? '';
    const writable = state === 'template' || (state === 'empty' && !existing);
    if (next && writable && !sameSeoValue(field, next, existing)) {
      changes.push({ field, previous: product[field] ?? null, next: channelValue(field, next) });
      planned[field] = next;
    } else if (existing) {
      kept.push(field);
    }
  }

  const classification: SeoPushResult['classification'] =
    changes.length === 0 ? (state === 'manual' ? 'preserve' : 'skip') : state === 'template' ? 'overwrite' : 'fill';
  const summary = { classification, sent: changes.map((change) => change.field), kept, current, planned };
  if (changes.length === 0) return { status: 'skipped', ...summary };
  if (options.dryRun) return { status: 'planned', ...summary };

  await options.onBeforeWrite?.(changes);
  await putSeo(url, headers, Object.fromEntries(changes.map((change) => [change.field, change.next])));
  return { status: 'sent', ...summary };
}

/**
 * Rollback de um envio: devolve o valor anterior de cada campo, mas só onde a
 * Nuvemshop ainda tem exatamente o valor que o HUB gravou. Se alguém editou
 * depois, o campo vira conflito e não é tocado.
 */
export async function restoreSeoOnNuvemshop(
  listingId: string,
  changes: SeoFieldChange[]
): Promise<{ restored: string[]; conflicts: string[] }> {
  const { base, headers } = await auth();
  const url = `${base}/products/${encodeURIComponent(listingId)}`;
  const product = await readListing(url, headers, listingId);
  const body: Record<string, unknown> = {};
  const conflicts: string[] = [];
  for (const change of changes) {
    if (sameSeoValue(change.field, product[change.field], change.next)) {
      body[change.field] = change.previous ?? (change.field === 'tags' ? '' : { pt: '' });
    } else {
      conflicts.push(change.field);
    }
  }
  const restored = Object.keys(body);
  if (restored.length > 0) await putSeo(url, headers, body);
  return { restored, conflicts };
}
