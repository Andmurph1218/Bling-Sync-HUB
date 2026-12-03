import { describe, expect, it } from 'vitest';
import { evaluateCatalogChecklist } from '../catalog/completeness.js';
import { describeChannelIntegration, describeChannelReadiness } from '../catalog/integration-status.js';
import { instantiateConnector } from '../connectors/ipaas/connector.js';
import { loadConnectors } from '../connectors/load.js';

function checklist(overrides: Partial<Parameters<typeof evaluateCatalogChecklist>[0]> = {}) {
  return evaluateCatalogChecklist({
    erpId: '1',
    sku: 'SKU-1',
    hasCoverImage: true,
    hubCategoryId: 'cat',
    erpCategoryMapped: true,
    mappedPlatforms: ['nuvemshop'],
    greenPlatforms: ['nuvemshop'],
    eanStatus: 'valid',
    eanRequired: false,
    ncmStatus: 'valid',
    ncmFiscalRisk: false,
    price: 10,
    hasDuplicateCandidate: false,
    channels: ['nuvemshop'],
    ...overrides,
  });
}

describe('status de integração por canal', () => {
  it('marca vinculado e apto como conectado', () => {
    const view = describeChannelIntegration({
      platform: 'nuvemshop',
      linkStatus: 'linked',
      sendRequested: false,
      checklist: checklist(),
    });
    expect(view.visual).toBe('connected');
    expect(view.ready).toBe(true);
  });

  it('explica a categoria que falta sem tratar como bloqueio crítico', () => {
    const view = describeChannelIntegration({
      platform: 'nuvemshop',
      linkStatus: null,
      sendRequested: false,
      checklist: checklist({ hubCategoryId: null, erpCategoryMapped: false, mappedPlatforms: [], greenPlatforms: [] }),
    });
    expect(view.visual).toBe('pending');
    expect(view.tooltip).toBe('Falta vincular categoria no HUB');
    expect(view.blockers.some((item) => item.where === 'hub')).toBe(true);
  });

  it('lista cada pendência uma vez e separa categoria do HUB da categoria do canal', () => {
    const view = describeChannelIntegration({
      platform: 'nuvemshop',
      linkStatus: null,
      sendRequested: false,
      checklist: checklist({ hubCategoryId: null, erpCategoryMapped: false, mappedPlatforms: [], greenPlatforms: [] }),
    });
    const titles = view.blockers.map((item) => item.title);
    expect(new Set(titles).size).toBe(titles.length);
    expect(titles).toContain('Falta vincular categoria no HUB');
    expect(titles).toContain('Categoria do canal não mapeada');
    expect(view.blockers.every((item) => typeof item.blocks === 'boolean')).toBe(true);
  });

  it('bloqueia SKU vazio e NCM inválido', () => {
    const view = describeChannelIntegration({
      platform: 'nuvemshop',
      linkStatus: null,
      sendRequested: true,
      checklist: checklist({ sku: '', ncmStatus: 'invalid' }),
    });
    expect(view.visual).toBe('blocked');
    expect(view.blockers.map((item) => item.code)).toEqual(expect.arrayContaining(['sku', 'ncm']));
  });

  it('mostra âmbar quando o produto vinculado tem NCM bloqueado', () => {
    const view = describeChannelIntegration({
      platform: 'nuvemshop',
      linkStatus: 'vinculado',
      sendRequested: false,
      checklist: checklist({ ncmStatus: 'pending_approval' }),
    });
    expect(view.visual).toBe('attention');
    expect(view.label).toBe('Vinculado com Pendência');
    expect(view.ready).toBe(false);
  });

  it('mostra integrado com pendência quando a completude falta, não bloqueado', () => {
    const view = describeChannelIntegration({
      platform: 'nuvemshop',
      linkStatus: 'vinculado',
      sendRequested: false,
      checklist: checklist({ price: null, hubCategoryId: null, erpCategoryMapped: false, mappedPlatforms: [], greenPlatforms: [], hasCoverImage: false }),
    });
    expect(view.visual).toBe('attention');
    expect(view.label).toBe('Vinculado com Pendência');
    expect(view.ready).toBe(false);
    expect(view.tooltip).toMatch(/completude/i);
  });

  it('trata sugestão de reconciliação como integrado, não como bloqueio', () => {
    const view = describeChannelIntegration({
      platform: 'nuvemshop',
      linkStatus: 'sugerido',
      sendRequested: false,
      checklist: checklist({ ncmStatus: 'unknown', hasCoverImage: false }),
    });
    expect(view.visual).toBe('attention');
    expect(view.ready).toBe(false);
  });

  it('deixa em branco quando não há vínculo nem pedido de envio', () => {
    const view = describeChannelIntegration({
      platform: 'nuvemshop',
      linkStatus: null,
      sendRequested: false,
      checklist: checklist(),
    });
    expect(view.visual).toBe('absent');
  });
});

describe('CRE por canal, independente da completude HUB', () => {
  const seo = { channel: 'nuvemshop', code: 'complete_ns_seo', description: 'Preencher tags, meta description e slug', potentialGain: 25 };
  const row = (overrides = {}) => ({
    score_ns: 72, score_ml: 76, publishable_ns: true, publishable_ml: true,
    calculated_at: '2026-12-03T06:00:00.000Z', blockers: ['ml_category_not_verified'],
    top_improvements: [seo, { channel: 'mercadolivre', code: 'verify_ml_category', description: 'Verificar categoria ML', potentialGain: 20 }],
    ...overrides,
  });

  it('usa 72 da Nuvemshop sem confundir o score do outro canal nem recomendações ML', () => {
    const view = describeChannelReadiness([row()], 'nuvemshop');
    expect(view.score).toBe(72);
    expect(view.canCreate).toBe(true);
    expect(view.blockers).toEqual([]);
    expect(view.improvements).toEqual([seo]);
    expect(view.calculatedAt).toBe('2026-12-03T06:00:00.000Z');
  });

  it('explica o bloqueio de criação ML mesmo com pontuação suficiente', () => {
    const view = describeChannelReadiness([row()], 'mercadolivre');
    expect(view.score).toBe(76);
    expect(view.canCreate).toBe(false);
    expect(view.blockers).toEqual([{ code: 'ml_category_not_verified', title: 'Categoria do Mercado Livre não verificada' }]);
  });

  it('não inventa 0 ou 100 quando falta avaliação de uma variante ativa', () => {
    expect(describeChannelReadiness([], 'nuvemshop').score).toBeNull();
    const view = describeChannelReadiness([row(), row({ score_ns: null, score_ml: null, calculated_at: null })], 'nuvemshop');
    expect(view.score).toBeNull();
    expect(view.variantsScored).toBe(1);
    expect(view.variantsTotal).toBe(2);
    expect(view.canCreate).toBeNull();
  });

  it('mostra a pior variante ativa e deduplica as melhorias do canal', () => {
    const view = describeChannelReadiness([row({ score_ns: 90 }), row()], 'nuvemshop');
    expect(view.score).toBe(72);
    expect(view.improvements).toEqual([seo]);
    expect(describeChannelReadiness([row({ score_ns: 0 })], 'nuvemshop').score).toBe(0);
  });

  it.each([[79, 'attention'], [80, 'connected']])('marca vínculo com CRE %s sem mudar a permissão de envio', (score, visual) => {
    const view = describeChannelIntegration({
      platform: 'nuvemshop', linkStatus: 'linked', sendRequested: false,
      checklist: checklist(), readinessScore: Number(score),
    });
    expect(view.percent).toBe(100);
    expect(view.visual).toBe(visual);
    expect(view.ready).toBe(true);
    if (visual === 'attention') expect(view.tooltip).toContain('79%');
  });

  it('não transforma produto não vinculado em vinculado por ter CRE baixo', () => {
    expect(describeChannelIntegration({
      platform: 'nuvemshop', linkStatus: null, sendRequested: false,
      checklist: checklist(), readinessScore: 72,
    }).visual).toBe('absent');
  });
});

describe('fábrica de conectores', () => {
  it('só instancia Bling e Nuvemshop conectados e ignora o Mercado Livre desligado', async () => {
    await loadConnectors();
    expect(instantiateConnector('bling', true)?.id).toBe('bling');
    expect(instantiateConnector('nuvemshop', true)?.id).toBe('nuvemshop');
    expect(instantiateConnector('bling', false)).toBeNull();
    expect(instantiateConnector('mercadolivre', true)).toBeNull();
    expect(instantiateConnector('shopee', true)).toBeNull();
    const shop = instantiateConnector('nuvemshop', true);
    expect(shop?.getReadinessRequirements().map((item) => item.code)).toContain('category');
  });
});
