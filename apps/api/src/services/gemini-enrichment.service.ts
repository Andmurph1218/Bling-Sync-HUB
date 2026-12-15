import sanitizeHtml from 'sanitize-html';
import { z } from 'zod';
import { env } from '../config/env.js';
import { recordGeminiUsage, reserveGeminiCalls, TokenUsage } from './gemini-usage.service.js';
import {
  buildEnrichmentPrompt,
  EnrichmentInput,
  parseEnrichmentResponse,
  ProductEnrichment,
} from './gemini-product-enrichment.js';

/** Mínimo que o serviço precisa do cliente Gemini. Testes injetam um fake; produção usa o SDK. */
export interface GeminiTextClient {
  generate(prompt: string, options?: { json?: boolean }): Promise<string>;
}

export interface GeminiUsageMetadata {
  promptTokenCount?: number;
  candidatesTokenCount?: number;
  cachedContentTokenCount?: number;
  totalTokenCount?: number;
  thoughtsTokenCount?: number;
}

export interface GoogleGenAIInstance {
  models: {
    generateContent(input: {
      model: string;
      contents: string;
      config?: { responseMimeType?: string };
    }): Promise<{ text?: string; usageMetadata?: GeminiUsageMetadata }>;
  };
}

export function tokenUsageOf(meta: GeminiUsageMetadata | undefined): TokenUsage {
  return {
    prompt: meta?.promptTokenCount ?? 0,
    // Tokens de raciocínio são cobrados como saída.
    output: (meta?.candidatesTokenCount ?? 0) + (meta?.thoughtsTokenCount ?? 0),
    cached: meta?.cachedContentTokenCount ?? 0,
    total: meta?.totalTokenCount ?? null,
  };
}

/** Adapta o SDK oficial ao contrato mínimo do serviço. O pacote é ESM — o import é dinâmico porque a API é CommonJS. */
export class GoogleGenAITextClient implements GeminiTextClient {
  private ai: GoogleGenAIInstance | null = null;

  constructor(
    private readonly apiKey: string,
    private readonly model: string
  ) {}

  private async client(): Promise<GoogleGenAIInstance> {
    if (!this.ai) {
      const { GoogleGenAI } = await import('@google/genai');
      this.ai = new GoogleGenAI({ apiKey: this.apiKey }) as unknown as GoogleGenAIInstance;
    }
    return this.ai;
  }

  /** Testes injetam o SDK simulado; produção carrega o real sob demanda. */
  setInstanceForTests(instance: GoogleGenAIInstance): void {
    this.ai = instance;
  }

  /**
   * Toda chamada real passa pelo hard cap diário: reserva antes (lança
   * GeminiDailyCapError sem chamar) e registra os tokens da resposta depois.
   */
  async generate(prompt: string, options?: { json?: boolean }): Promise<string> {
    await reserveGeminiCalls(1);
    const ai = await this.client();
    const response = await ai.models.generateContent({
      model: this.model,
      contents: prompt,
      config: options?.json ? { responseMimeType: 'application/json' } : undefined,
    });
    await recordGeminiUsage(tokenUsageOf(response.usageMetadata)).catch(() => undefined);
    return response.text ?? '';
  }
}

export const GEMINI_CREDIT_EXHAUSTED_MESSAGE =
  'Gemini 402: crédito esgotado. Verifique o AI Studio do projeto da chave GEMINI_API_KEY.';

/** 402 / RESOURCE_EXHAUSTED de pré-pagamento: nenhuma chamada passa até recarregar o crédito. */
export function isGeminiCreditExhausted(error: unknown): boolean {
  const text = error instanceof Error ? error.message : String(error);
  return /"code"\s*:\s*402\b|prepayment credits are depleted/i.test(text);
}

export function geminiNotConfiguredMessage(): string {
  return 'GEMINI_API_KEY não configurada. Defina a chave no ambiente para usar o enriquecimento por IA.';
}

const ncmResponseSchema = z.object({
  ncm: z.string().optional().nullable(),
  justificativa: z.string().optional().nullable(),
});

const duplicateResponseSchema = z.object({
  duplicado: z.boolean().optional().nullable(),
  justificativa: z.string().optional().nullable(),
});

const fragileResponseSchema = z.object({
  descartavel: z.boolean().optional().nullable(),
  justificativa: z.string().optional().nullable(),
});

export interface NcmSuggestion {
  ncm: string | null;
  justification: string;
}

export interface DuplicateVerdict {
  duplicate: boolean;
  justification: string;
}

export interface DuplicateProductInput {
  name: string | null;
  sku: string | null;
  brand?: string | null;
}

export interface FragileVerdict {
  disposable: boolean;
  justification: string;
}

export interface FragileProductInput {
  name: string | null;
  sku: string | null;
  hasPrice: boolean;
  hasStock: boolean;
  hasImage: boolean;
}

const seoResponseSchema = z.object({
  tags: z.array(z.string()).optional().nullable(),
  metaDescription: z.string().optional().nullable(),
  slug: z.string().optional().nullable(),
});

const nameResponseSchema = z.object({
  suggestedName: z.string().optional().nullable(),
  justification: z.string().optional().nullable(),
});

const attributesResponseSchema = z.object({
  weight: z.number().optional().nullable(),
  dimensions: z.string().optional().nullable(),
  brand: z.string().optional().nullable(),
  ean: z.string().optional().nullable(),
  justification: z.string().optional().nullable(),
});

export interface SeoMetadata {
  tags: string[];
  metaDescription: string | null;
  slug: string | null;
}

export interface NameSuggestion {
  suggestedName: string | null;
  justification: string;
}

export interface MissingAttributes {
  weight: number | null;
  dimensions: string | null;
  brand: string | null;
  /** Nunca inventado — null quando o modelo não tem fonte confiável. */
  ean: string | null;
  justification: string;
}

/** URL-friendly: minúsculo, hífens, sem acentos. */
function normalizeSlug(raw: string): string {
  return raw
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 120);
}

const DESCRIPTION_ALLOWED_TAGS = ['p', 'ul', 'ol', 'li', 'strong', 'em', 'b', 'i', 'br', 'h3'];

function stripCodeFences(text: string): string {
  return text.trim().replace(/^```(?:json|html)?\s*/i, '').replace(/\s*```$/, '').trim();
}

function parseJson<T>(text: string, schema: z.ZodType<T>): T {
  const cleaned = stripCodeFences(text);
  try {
    return schema.parse(JSON.parse(cleaned));
  } catch {
    throw new Error('gemini_invalid_response');
  }
}

/** Sugestões do Gemini. Nunca escreve no Bling nem no catálogo — quem chama decide o que fazer. */
export class GeminiEnrichmentService {
  constructor(
    private readonly client: GeminiTextClient | null = null,
    private readonly apiKey: string = env.GEMINI_API_KEY,
    private readonly model: string = env.GEMINI_MODEL
  ) {}

  private resolvedClient(): GeminiTextClient {
    if (this.client) return this.client;
    if (!this.apiKey.trim()) throw new Error(geminiNotConfiguredMessage());
    return new GoogleGenAITextClient(this.apiKey, this.model);
  }

  /** UMA chamada com todos os campos pedidos (ver gemini-product-enrichment.ts). */
  async enrichProduct(input: EnrichmentInput): Promise<ProductEnrichment> {
    const text = await this.resolvedClient().generate(buildEnrichmentPrompt(input), { json: true });
    return parseEnrichmentResponse(text, input);
  }

  /** Sugere um NCM de 8 dígitos. Resposta fora do formato vira `null` — nunca inventamos dígitos. */
  async suggestNcm(productName: string, description: string | null): Promise<NcmSuggestion> {
    const text = await this.resolvedClient().generate(
      `Você é um especialista em classificação fiscal brasileira (NCM — Mercosul).\n` +
        `Produto: ${productName}\n` +
        `Descrição atual: ${description?.trim() || '(vazia)'}\n` +
        `Responda APENAS um JSON: {"ncm":"<8 dígitos>","justificativa":"<por que esse código>"}.\n` +
        `Se não houver segurança para classificar, responda {"ncm":null,"justificativa":"<motivo>"}.`,
      { json: true }
    );
    const parsed = parseJson(text, ncmResponseSchema);
    const digits = (parsed.ncm ?? '').replace(/\D/g, '');
    return {
      ncm: digits.length === 8 ? digits : null,
      justification: (parsed.justificativa ?? '').trim(),
    };
  }

  /** Gera descrição rica em HTML e remove qualquer marcação fora da whitelist. */
  async generateRichDescription(
    productName: string,
    brand: string | null,
    category: string | null
  ): Promise<string> {
    const text = await this.resolvedClient().generate(
      `Escreva uma descrição de e-commerce em HTML para o produto abaixo, em pt-BR.\n` +
        `Produto: ${productName}\nMarca: ${brand?.trim() || 'não informada'}\nCategoria: ${category?.trim() || 'não informada'}\n` +
        `Use apenas as tags <p>, <ul>, <ol>, <li>, <strong>, <em>, <br>, <h3>. ` +
        `Estruture: 1 parágrafo de abertura, uma lista <ul> de benefícios/características e um parágrafo final. ` +
        `Não invente especificações técnicas que não estejam no nome. Responda APENAS o HTML.`
    );
    return sanitizeHtml(stripCodeFences(text), {
      allowedTags: DESCRIPTION_ALLOWED_TAGS,
      allowedAttributes: {},
    }).trim();
  }

  /** Decide se dois cadastros são o mesmo produto físico. Base da fila de deduplicação (Fase 2). */
  async detectDuplicate(productA: DuplicateProductInput, productB: DuplicateProductInput): Promise<DuplicateVerdict> {
    const text = await this.resolvedClient().generate(
      `Dois cadastros de produto. Decida se são o MESMO produto físico (mesma marca, modelo, voltagem e conteúdo).\n` +
        `A: nome="${productA.name ?? ''}" sku="${productA.sku ?? ''}" marca="${productA.brand ?? ''}"\n` +
        `B: nome="${productB.name ?? ''}" sku="${productB.sku ?? ''}" marca="${productB.brand ?? ''}"\n` +
        `Responda APENAS um JSON: {"duplicado":true|false,"justificativa":"<motivo>"}.`,
      { json: true }
    );
    const parsed = parseJson(text, duplicateResponseSchema);
    return {
      duplicate: parsed.duplicado === true,
      justification: (parsed.justificativa ?? '').trim(),
    };
  }

  /**
   * Score de descarte: o cadastro parece produto real ou teste/erro?
   * A IA só classifica — arquivar continua decisão do operador.
   */
  /** SEO da Nuvemshop: 5–8 tags, meta description com CTA e slug sem acento. */
  async generateSeoMetadata(
    productName: string,
    brand: string | null,
    description: string | null,
    category: string | null
  ): Promise<SeoMetadata> {
    const text = await this.resolvedClient().generate(
      `Você é um especialista em SEO de e-commerce (Nuvemshop), em pt-BR.\n` +
        `Produto: ${productName}\nMarca: ${brand?.trim() || 'não informada'}\n` +
        `Categoria: ${category?.trim() || 'não informada'}\n` +
        `Descrição: ${description?.trim().slice(0, 500) || '(vazia)'}\n` +
        `Responda APENAS um JSON: {"tags":["..."],"metaDescription":"...","slug":"..."}.\n` +
        `Regras: tags = 5 a 8 palavras-chave relevantes (ex: "analisador de energia", "medidor trifásico"); ` +
        `metaDescription = 120 a 155 caracteres com call-to-action; ` +
        `slug = minúsculo, hífens, sem acentos (ex: "analisador-energia-carlo-gavazzi-em210").`,
      { json: true }
    );
    const parsed = parseJson(text, seoResponseSchema);
    const tags = (parsed.tags ?? [])
      .map((tag) => String(tag).trim())
      .filter((tag) => tag.length > 0)
      .slice(0, 8);
    const metaDescription = (parsed.metaDescription ?? '').trim() || null;
    const slug = parsed.slug ? normalizeSlug(parsed.slug) : null;
    return { tags, metaDescription, slug };
  }

  /**
   * Padrão "[Tipo] [Marca] [Modelo/Código] [Especificação]". O SKU NUNCA vai no
   * nome — se a IA devolver o SKU embutido, ele é removido aqui.
   */
  async standardizeProductName(
    currentName: string,
    brand: string | null,
    sku: string | null
  ): Promise<NameSuggestion> {
    const text = await this.resolvedClient().generate(
      `Padronize o nome deste produto de e-commerce, em pt-BR.\n` +
        `Nome atual: "${currentName}"\nMarca: "${brand?.trim() || 'não informada'}"\nSKU: "${sku?.trim() || ''}"\n` +
        `Formato padrão: "[Tipo de Produto] [Marca] [Modelo/Código] [Especificação Principal]" ` +
        `(ex: "Analisador de Energia Carlo Gavazzi EM210 5A RS485").\n` +
        `Se o nome atual já estiver bom (30-120 caracteres, com marca e tipo), responda com o próprio nome e ` +
        `justification "Nome já está padronizado". Se o nome for apenas um SKU/código, gere um nome completo.\n` +
        `NUNCA inclua o SKU no nome sugerido — ele já tem campo próprio no cadastro.\n` +
        `Responda APENAS um JSON: {"suggestedName":"...","justification":"..."}.`,
      { json: true }
    );
    const parsed = parseJson(text, nameResponseSchema);
    let suggestedName = (parsed.suggestedName ?? '').trim() || null;
    const skuTrim = sku?.trim() ?? '';
    if (suggestedName && skuTrim.length >= 4) {
      // Defesa: se a IA embutiu o SKU no nome, remove a ocorrência exata.
      const cleaned = suggestedName.replace(skuTrim, '').replace(/\s{2,}/g, ' ').trim();
      if (cleaned.length >= 3) suggestedName = cleaned;
    }
    return {
      suggestedName,
      justification: (parsed.justification ?? '').trim(),
    };
  }

  /**
   * Preenche peso (g), dimensões ("LxAxP" mm), marca e EAN quando faltam.
   * O EAN é null-safe: sem fonte confiável, a IA devolve null e o serviço
   * descarta qualquer valor que não seja 8/13/14 dígitos.
   */
  async suggestMissingAttributes(
    productName: string,
    currentSnapshot: {
      weight?: number | null;
      dimensions?: string | null;
      brand?: string | null;
      ean?: string | null;
    }
  ): Promise<MissingAttributes> {
    const text = await this.resolvedClient().generate(
      `Preencha atributos técnicos faltantes deste produto, usando conhecimento do modelo.\n` +
        `Produto: "${productName}"\n` +
        `Atributos já cadastrados (NÃO repita): peso=${currentSnapshot.weight ?? '(vazio)'}g, ` +
        `dimensões=${currentSnapshot.dimensions ?? '(vazio)'}, marca=${currentSnapshot.brand ?? '(vazio)'}, ` +
        `ean=${currentSnapshot.ean ?? '(vazio)'}\n` +
        `Responda APENAS um JSON: {"weight":<gramas|null>,"dimensions":"<LxAxP mm|null>","brand":"<marca|null>","ean":"<EAN|null>","justification":"<motivo>"}.\n` +
        `Regras: weight em gramas; dimensions no formato "100x50x25" (mm); ` +
        `NUNCA invente um EAN — se não souber o código real, responda "ean":null e justifique.`,
      { json: true }
    );
    const parsed = parseJson(text, attributesResponseSchema);
    const weight =
      typeof parsed.weight === 'number' && Number.isFinite(parsed.weight) && parsed.weight > 0
        ? Math.round(parsed.weight)
        : null;
    const dimensions =
      parsed.dimensions && /^\d{1,4}\s*[x×]\s*\d{1,4}\s*[x×]\s*\d{1,4}$/i.test(parsed.dimensions.trim())
        ? parsed.dimensions.trim()
        : null;
    const brand = (parsed.brand ?? '').trim() || null;
    const eanDigits = (parsed.ean ?? '').replace(/\D/g, '');
    const ean = [8, 12, 13, 14].includes(eanDigits.length) ? eanDigits : null;
    return {
      weight,
      dimensions,
      brand,
      ean,
      justification: (parsed.justification ?? '').trim(),
    };
  }

  async classifyFragile(product: FragileProductInput): Promise<FragileVerdict> {
    const text = await this.resolvedClient().generate(
      `Analise este cadastro de produto e decida se ele parece um produto real ou um cadastro de teste/erro.\n` +
        `Nome: "${product.name ?? ''}"\nSKU: "${product.sku ?? ''}"\n` +
        `Preço cadastrado: ${product.hasPrice ? 'sim' : 'não'}\n` +
        `Estoque em algum depósito: ${product.hasStock ? 'sim' : 'não'}\n` +
        `Tem imagem: ${product.hasImage ? 'sim' : 'não'}\n` +
        `Responda APENAS um JSON: {"descartavel":true|false,"justificativa":"<motivo>"}.\n` +
        `descartavel=true só quando o cadastro parecer teste, erro ou lixo — nunca por produto real simplesmente sem dados.`,
      { json: true }
    );
    const parsed = parseJson(text, fragileResponseSchema);
    return {
      disposable: parsed.descartavel === true,
      justification: (parsed.justificativa ?? '').trim(),
    };
  }
}
