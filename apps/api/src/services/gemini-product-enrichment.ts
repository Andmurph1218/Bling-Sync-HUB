import sanitizeHtml from 'sanitize-html';
import { z } from 'zod';
import { deriveShortDescription, SHORT_DESCRIPTION_MAX } from './short-description.js';

/**
 * Enriquecimento em UMA chamada por produto (antes eram até 5: NCM, descrição,
 * SEO, nome e atributos). O prompt tem duas partes:
 *   1) ENRICH_INSTRUCTIONS — texto fixo, idêntico em todas as chamadas e no
 *      início, para o cache implícito do Gemini reaproveitar o prefixo;
 *   2) os dados do produto e a lista de campos pedidos — no final.
 * O mesmo prompt serve à chamada síncrona e à Batch API.
 */

export type EnrichmentField = 'ncm' | 'description' | 'seo' | 'name' | 'attributes';

export interface EnrichmentInput {
  name: string;
  sku: string | null;
  brand: string | null;
  category: string | null;
  /** Descrição atual em texto (contexto para NCM/SEO); nunca reescrita se já existe. */
  description: string | null;
  fields: EnrichmentField[];
  /** Atributos que já existem não são pedidos de novo. */
  known: { weightGrams: number | null; dimensionsMm: string | null; brand: string | null; ean: string | null };
}

export const ENRICH_INSTRUCTIONS = [
  'Você é o especialista de cadastro de um e-commerce brasileiro de material elétrico e automação industrial.',
  'Recebe UM produto e devolve APENAS um objeto JSON (sem markdown) com os campos pedidos em "campos_pedidos".',
  'Campo não pedido ou sem informação confiável: omita ou use null. Nunca invente especificação técnica, EAN ou medida.',
  '',
  'Formato de cada campo:',
  '- "ncm": 8 dígitos do NCM (Mercosul) ou null se não houver segurança. "ncmJustificativa": 1 frase.',
  '- "descricaoComplementar": HTML em pt-BR só com <p>, <ul>, <ol>, <li>, <strong>, <em>, <br>, <h3>.',
  '  Estrutura: 1 parágrafo de abertura (nome + principais características), uma <ul> de características e 1 parágrafo final.',
  '- "descricaoCurta": texto puro (sem HTML), 1 a 2 frases, até 500 caracteres: nome padronizado + principais características.',
  '- "seoTitle": até 70 caracteres, com o tipo de produto, modelo e marca.',
  '- "seoDescription": 120 a 155 caracteres, com chamada para ação.',
  '- "tags": 5 a 8 termos de busca em minúsculas.',
  '- "slug": URL amigável, minúsculas, hífens, sem acentos.',
  '- "suggestedName": nome padronizado "Tipo + Modelo + Especificação + Marca", sem SKU; devolva o próprio nome se já estiver bom.',
  '  "nomeJustificativa": 1 frase.',
  '- "weight": peso em gramas (número). "dimensions": "LxAxP" em milímetros. "brand": marca. "ean": só se tiver fonte confiável, senão null.',
  '  "atributosJustificativa": 1 frase sobre a origem dos atributos.',
  '',
  'Mapeamento de "campos_pedidos": ncm → ncm/ncmJustificativa; description → descricaoComplementar/descricaoCurta;',
  'seo → seoTitle/seoDescription/tags/slug; name → suggestedName/nomeJustificativa; attributes → weight/dimensions/brand/ean/atributosJustificativa.',
].join('\n');

export function buildEnrichmentPrompt(input: EnrichmentInput): string {
  const product = {
    nome: input.name,
    sku: input.sku,
    marca: input.brand ?? input.known.brand,
    categoria: input.category,
    descricao_atual: input.description ? plainText(input.description).slice(0, 600) : null,
    atributos_existentes: {
      peso_g: input.known.weightGrams,
      dimensoes_mm: input.known.dimensionsMm,
      marca: input.known.brand,
      ean: input.known.ean,
    },
  };
  return `${ENRICH_INSTRUCTIONS}\n\n### PRODUTO\n${JSON.stringify(product)}\n### campos_pedidos\n${JSON.stringify(input.fields)}`;
}

const nullableText = z.string().nullable().optional();
const responseSchema = z.object({
  ncm: z.union([z.string(), z.number()]).nullable().optional(),
  ncmJustificativa: nullableText,
  descricaoComplementar: nullableText,
  descricaoCurta: nullableText,
  seoTitle: nullableText,
  seoDescription: nullableText,
  tags: z.array(z.string()).nullable().optional(),
  slug: nullableText,
  suggestedName: nullableText,
  nomeJustificativa: nullableText,
  weight: z.union([z.number(), z.string()]).nullable().optional(),
  dimensions: nullableText,
  brand: nullableText,
  ean: z.union([z.string(), z.number()]).nullable().optional(),
  atributosJustificativa: nullableText,
});

export interface ProductEnrichment {
  ncm: string | null;
  ncmJustification: string;
  richDescription: string | null;
  shortDescription: string | null;
  seoTitle: string | null;
  metaDescription: string | null;
  tags: string[];
  slug: string | null;
  suggestedName: string | null;
  nameJustification: string | null;
  weight: number | null;
  dimensions: string | null;
  brand: string | null;
  ean: string | null;
  attributesJustification: string | null;
}

const DESCRIPTION_ALLOWED_TAGS = ['p', 'ul', 'ol', 'li', 'strong', 'em', 'b', 'i', 'br', 'h3'];

function plainText(html: string): string {
  return sanitizeHtml(html, { allowedTags: [], allowedAttributes: {} })
    .replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'").replace(/&nbsp;/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function clipWords(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const space = cut.lastIndexOf(' ');
  return (space > max * 0.6 ? cut.slice(0, space) : cut).trim();
}

export function normalizeSlug(raw: string): string {
  return raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 120);
}

function text(value: string | null | undefined): string | null {
  const trimmed = value?.replace(/\s+/g, ' ').trim();
  return trimmed ? trimmed : null;
}

const EAN_LENGTHS = new Set([8, 12, 13, 14]);

function stripFences(raw: string): string {
  return raw.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
}

/**
 * Valida a resposta e devolve só o que foi pedido. Campo inválido vira null
 * (NCM ≠ 8 dígitos, EAN fora de 8/12/13/14, dimensão fora de LxAxP…) — o resto
 * da resposta é aproveitado, sem nova chamada.
 */
export function parseEnrichmentResponse(raw: string, input: EnrichmentInput): ProductEnrichment {
  let parsed: z.infer<typeof responseSchema>;
  try {
    parsed = responseSchema.parse(JSON.parse(stripFences(raw)));
  } catch {
    throw new Error('gemini_invalid_response');
  }
  const wants = new Set(input.fields);
  const result: ProductEnrichment = {
    ncm: null, ncmJustification: '', richDescription: null, shortDescription: null,
    seoTitle: null, metaDescription: null, tags: [], slug: null,
    suggestedName: null, nameJustification: null,
    weight: null, dimensions: null, brand: null, ean: null, attributesJustification: null,
  };

  if (wants.has('ncm')) {
    const digits = String(parsed.ncm ?? '').replace(/\D/g, '');
    result.ncm = digits.length === 8 ? digits : null;
    result.ncmJustification = text(parsed.ncmJustificativa) ?? '';
  }
  if (wants.has('description')) {
    const html = parsed.descricaoComplementar
      ? sanitizeHtml(stripFences(parsed.descricaoComplementar), { allowedTags: DESCRIPTION_ALLOWED_TAGS, allowedAttributes: {} }).trim()
      : '';
    result.richDescription = html || null;
    const short = parsed.descricaoCurta ? plainText(parsed.descricaoCurta) : '';
    result.shortDescription = short.length >= 20
      ? clipWords(short, SHORT_DESCRIPTION_MAX)
      : deriveShortDescription(result.richDescription, input.name);
  }
  if (wants.has('seo')) {
    result.seoTitle = text(parsed.seoTitle) ? clipWords(text(parsed.seoTitle)!, 70) : null;
    const meta = text(parsed.seoDescription);
    result.metaDescription = meta && meta.length >= 50 ? clipWords(meta, 160) : null;
    result.tags = [...new Set((parsed.tags ?? []).map((tag) => tag.trim().toLowerCase()).filter(Boolean))].slice(0, 8);
    const slug = parsed.slug ? normalizeSlug(parsed.slug) : '';
    result.slug = slug.length >= 3 ? slug : null;
  }
  if (wants.has('name')) {
    const name = text(parsed.suggestedName);
    result.suggestedName = name && name !== input.name.trim() ? clipWords(name, 120) : null;
    result.nameJustification = result.suggestedName ? text(parsed.nomeJustificativa) : null;
  }
  if (wants.has('attributes')) {
    const weight = Number(parsed.weight);
    result.weight = input.known.weightGrams || !Number.isFinite(weight) || weight <= 0 || weight > 1_000_000 ? null : Math.round(weight);
    const dims = text(parsed.dimensions)?.toLowerCase().replace(/\s+/g, '').replace(/×/g, 'x') ?? null;
    result.dimensions = !input.known.dimensionsMm && dims && /^\d+(\.\d+)?x\d+(\.\d+)?x\d+(\.\d+)?$/.test(dims) ? dims : null;
    const brand = text(parsed.brand);
    result.brand = !input.known.brand && brand ? brand.slice(0, 60) : null;
    const ean = String(parsed.ean ?? '').replace(/\D/g, '');
    result.ean = !input.known.ean && EAN_LENGTHS.has(ean.length) ? ean : null;
    result.attributesJustification =
      result.weight || result.dimensions || result.brand || result.ean ? text(parsed.atributosJustificativa) : null;
  }
  return result;
}
