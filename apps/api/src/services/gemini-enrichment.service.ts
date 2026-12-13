import sanitizeHtml from 'sanitize-html';
import { z } from 'zod';
import { env } from '../config/env.js';

/** Mínimo que o serviço precisa do cliente Gemini. Testes injetam um fake; produção usa o SDK. */
export interface GeminiTextClient {
  generate(prompt: string, options?: { json?: boolean }): Promise<string>;
}

interface GoogleGenAIInstance {
  models: {
    generateContent(input: {
      model: string;
      contents: string;
      config?: { responseMimeType?: string };
    }): Promise<{ text?: string }>;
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

  async generate(prompt: string, options?: { json?: boolean }): Promise<string> {
    const ai = await this.client();
    const response = await ai.models.generateContent({
      model: this.model,
      contents: prompt,
      config: options?.json ? { responseMimeType: 'application/json' } : undefined,
    });
    return response.text ?? '';
  }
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
