import { describe, expect, it } from 'vitest';
import { BlingErpConnector, LiveBlingCatalogReader } from '../connectors/bling/bling-erp.js';

/**
 * PROPOSTA (vermelho do TDD) — contrato do PATCH /produtos/{id} segundo o
 * OpenAPI oficial do Bling v3 (ProdutosDadosPatchDTO):
 * - não existe `descricao` nem `seo`; a descrição longa é `descricaoComplementar`
 *   (o mesmo campo que o HUB lê no sync, em connectors/bling/mappers.ts);
 * - PATCH é parcial: um produto com variações não precisa reenviar `variacoes`,
 *   e o HUB nunca envia preço/estoque (soberania do ERP).
 */
class ScriptedReader extends LiveBlingCatalogReader {
  readonly calls: Array<{ method: string; path: string; body?: unknown }> = [];

  protected override async call<T>(method: 'GET' | 'POST' | 'PATCH', path: string, body?: unknown): Promise<{ status: number; data: T }> {
    this.calls.push({ method, path, body });
    return { status: 200, data: {} as T };
  }
}

const SUGGESTION = {
  title: 'Placa 4x4 Pial Silentoque',
  description: '<p>Placa 4x4 com 1 posto duplo e 1 posto.</p>',
  ncm: '85389090',
  tags: ['placa 4x4'],
  metaDescription: 'Compre a placa 4x4 Pial com acabamento perfeito para sua instalação. Confira já!',
  slug: 'placa-4x4-pial',
  weight: 100,
  dimensions: '120x120x35',
  brand: 'Pial Legrand',
};

describe('PATCH de cadastro no Bling — campos aceitos pela API v3', () => {
  it('descrição vai em descricaoComplementar; campos inexistentes (descricao, seo) não são enviados', async () => {
    const reader = new ScriptedReader();
    await new BlingErpConnector(reader).updateProductData('16273545801', SUGGESTION);
    const body = reader.calls[0]?.body as Record<string, unknown>;
    expect(body.descricaoComplementar).toBe(SUGGESTION.description);
    expect(body).not.toHaveProperty('descricao');
    expect(body).not.toHaveProperty('seo');
  });

  it('produto com variações: PATCH parcial do pai sem reenviar variacoes, preço ou estoque', async () => {
    const reader = new ScriptedReader();
    await new BlingErpConnector(reader).updateProductData('15936068545', SUGGESTION);
    expect(reader.calls).toHaveLength(1);
    const body = reader.calls[0].body as Record<string, unknown>;
    expect(body).not.toHaveProperty('variacoes');
    expect(body).not.toHaveProperty('preco');
    expect(body).not.toHaveProperty('estoque');
    expect(body).toMatchObject({ nome: SUGGESTION.title, tributacao: { ncm: '85389090' }, marca: 'Pial Legrand' });
  });
});
