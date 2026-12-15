import { ChannelSeo } from '../strategy/types.js';

/**
 * SEO é dado de conteúdo do HUB (PIM) e só vai ao marketplace quando o operador
 * publica o produto: aqui, no POST /products da Nuvemshop. Não há push em massa
 * nem atualização de SEO de anúncio existente. O Bling v3 não tem campo de SEO
 * e o Mercado Livre também não. Limites da API 2025-03:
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
  /** seoTitle aprovado no HUB; sem ele, o título SEO deriva do nome. */
  seo_title?: string | null;
}): ChannelSeo | undefined {
  const description = product.meta_description?.trim() ? clip(product.meta_description, NUVEMSHOP_SEO_DESCRIPTION_MAX) : '';
  const tags = [...new Set(parseKeywords(product.keywords))].join(', ');
  const handle = product.seo_slug?.trim() ? slugify(product.seo_slug) : '';
  if (!description && !tags && !handle) return undefined;
  const titleSource = product.seo_title?.trim() || product.name?.trim() || '';
  const title = titleSource ? clip(titleSource, NUVEMSHOP_SEO_TITLE_MAX) : '';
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
