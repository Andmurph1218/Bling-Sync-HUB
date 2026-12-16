import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  BlingErpConnector,
  BlingPostTimeoutError,
  LiveBlingCatalogReader,
  runBlingCall,
} from '../connectors/bling/bling-erp.js';
import { ErpRejectedError } from '../connectors/strategy/types.js';
import { GeminiEnrichmentService, geminiNotConfiguredMessage } from '../services/gemini-enrichment.service.js';

class ScriptedReader extends LiveBlingCatalogReader {
  readonly calls: Array<{ method: string; path: string; body?: unknown }> = [];

  constructor(
    private readonly respond: (method: string, path: string, body?: unknown) => { status: number; data: unknown }
  ) {
    super();
  }

  protected override async call<T>(method: 'GET' | 'POST' | 'PATCH', path: string, body?: unknown): Promise<{ status: number; data: T }> {
    this.calls.push({ method, path, body });
    return this.respond(method, path, body) as { status: number; data: T };
  }
}

describe('updateProductData — primeira escrita do HUB no ERP', () => {
  it('envia PATCH /produtos/{id} mapeando campos neutros para o payload do Bling', async () => {
    const reader = new ScriptedReader(() => ({ status: 200, data: { data: { id: 77 } } }));
    const connector = new BlingErpConnector(reader);
    await connector.updateProductData('77', {
      title: 'Nome melhor',
      description: '<p>Desc</p>',
      ncm: '85362000',
    });
    expect(reader.calls).toEqual([{
      method: 'PATCH',
      path: '/produtos/77',
      body: { nome: 'Nome melhor', descricaoComplementar: '<p>Desc</p>', tributacao: { ncm: '85362000' } },
    }]);
  });

  it('descrição curta vai em descricaoCurta (texto puro) e a rica em descricaoComplementar', async () => {
    const reader = new ScriptedReader(() => ({ status: 200, data: {} }));
    await new BlingErpConnector(reader).updateProductData('77', { description: '<p>Rica</p>', shortDescription: '  Curta em texto puro  ' });
    expect(reader.calls[0].body).toEqual({ descricaoComplementar: '<p>Rica</p>', descricaoCurta: 'Curta em texto puro' });
    const onlyShort = new ScriptedReader(() => ({ status: 200, data: {} }));
    await new BlingErpConnector(onlyShort).updateProductData('77', { shortDescription: 'Só a curta' });
    expect(onlyShort.calls[0].body).toEqual({ descricaoCurta: 'Só a curta' });
  });

  it('omite do PATCH os campos não informados', async () => {
    const reader = new ScriptedReader(() => ({ status: 200, data: {} }));
    const connector = new BlingErpConnector(reader);
    await connector.updateProductData('77', { ncm: '85362000' });
    expect(reader.calls[0].body).toEqual({ tributacao: { ncm: '85362000' } });
  });

  it('não chama o Bling quando não há nada para gravar', async () => {
    const reader = new ScriptedReader(() => ({ status: 200, data: {} }));
    const connector = new BlingErpConnector(reader);
    await connector.updateProductData('77', {});
    expect(reader.calls).toHaveLength(0);
  });

  it('não repete PATCH após 5xx — o Bling pode ter gravado', async () => {
    const reader = new ScriptedReader(() => ({ status: 500, data: {} }));
    const connector = new BlingErpConnector(reader);
    await expect(connector.updateProductData('77', { title: 'X' })).rejects.toBeInstanceOf(ErpRejectedError);
    expect(reader.calls).toHaveLength(1);
  });

  it('PATCH com timeout vira BlingPostTimeoutError sem nova tentativa', async () => {
    let calls = 0;
    await expect(runBlingCall('PATCH', async () => {
      calls += 1;
      throw new Error('bling_timeout');
    }, async () => undefined)).rejects.toBeInstanceOf(BlingPostTimeoutError);
    expect(calls).toBe(1);
  });
});

interface FakeGeminiClient {
  generate(prompt: string): Promise<string>;
}

function serviceWithText(text: string) {
  const client: FakeGeminiClient = { generate: async () => text };
  return { service: new GeminiEnrichmentService(client as never), client };
}

describe('GeminiEnrichmentService', () => {
  it('explica a falta de chave em vez de chamar a API', async () => {
    const service = new GeminiEnrichmentService(null, '');
    await expect(service.suggestNcm('Produto', null)).rejects.toThrow(geminiNotConfiguredMessage());
  });

  it('extrai NCM de 8 dígitos e justificativa da resposta JSON', async () => {
    const { service } = serviceWithText('{"ncm":"8536.20.00","justificativa":"Disjuntor/protetor de surtos"}');
    await expect(service.suggestNcm('Protetor de surtos', 'DPS 150V')).resolves.toEqual({
      ncm: '85362000',
      justification: 'Disjuntor/protetor de surtos',
    });
  });

  it('descarta NCM fora do formato sem inventar dígitos', async () => {
    const { service } = serviceWithText('{"ncm":"123","justificativa":"incerto"}');
    await expect(service.suggestNcm('Produto ambíguo', null)).resolves.toEqual({
      ncm: null,
      justification: 'incerto',
    });
  });

  it('sanitiza a descrição HTML mantendo só tags seguras', async () => {
    const { service } = serviceWithText(
      '<p>Ok</p><script>alert(1)</script><ul><li>Item</li></ul><a href="javascript:x">link</a>'
    );
    const html = await service.generateRichDescription('Protetor', 'Intelli', 'Elétrica');
    expect(html).toContain('<p>Ok</p>');
    expect(html).toContain('<li>Item</li>');
    expect(html).not.toContain('script');
    expect(html).not.toContain('javascript:');
    expect(html).not.toContain('<a ');
  });

  it('detectDuplicate devolve veredito booleano com justificativa', async () => {
    const { service } = serviceWithText('{"duplicado":true,"justificativa":"mesmo modelo e voltagem"}');
    await expect(
      service.detectDuplicate(
        { name: 'Protetor ATL-389 150V', sku: 'ATL-389', brand: 'Intelli' },
        { name: 'Protetor Contra Surtos MPD-P2 150V', sku: 'ATL-389B', brand: 'Intelli' }
      )
    ).resolves.toEqual({ duplicate: true, justification: 'mesmo modelo e voltagem' });
  });

  it('resposta fora de JSON vira erro tratável pelo worker', async () => {
    const { service } = serviceWithText('não é json');
    await expect(service.suggestNcm('Produto', null)).rejects.toThrow('gemini_invalid_response');
  });
});

// ---------------------------------------------------------------------------
// Fila + rotas com pg-mem
// ---------------------------------------------------------------------------
import crypto from 'node:crypto';
import request from 'supertest';
import { DataType, newDb } from 'pg-mem';
import { createApp } from '../app.js';
import { createUser } from '../auth/service.js';
import { loadConnectors } from '../connectors/load.js';
import { registerErpConnector } from '../connectors/strategy/factory.js';
import { ErpConnector } from '../connectors/strategy/types.js';
import { DbPoolLike, query, setPool } from '../db/pool.js';
import { runAllMigrationsUp } from '../db/migrator.js';
import { setRedis } from '../lib/redis.js';
import {
  processAiEnrichmentJob,
  selectAiEnrichmentCandidates,
  reportGeminiCreditExhausted,
  resetGeminiCreditLogForTests,
  setAiEnrichmentEnqueueForTests,
} from '../queues/ai-enrichment-worker.js';
import { logger } from '../lib/logger.js';
import { ENRICH_INSTRUCTIONS, EnrichmentInput, parseEnrichmentResponse } from '../services/gemini-product-enrichment.js';
import { GEMINI_CREDIT_EXHAUSTED_MESSAGE, isGeminiCreditExhausted } from '../services/gemini-enrichment.service.js';

const app = createApp();

async function insertProduct(fields: {
  erpId: string; sku: string; name?: string | null; description?: string | null;
  ncm?: string | null; brand?: string | null; category?: string | null;
  archived?: boolean; status?: string;
}): Promise<string> {
  const row = await query<{ id: string }>(
    `INSERT INTO master_products (
       erp_id, erp_sku, name, description, ncm, brand, category,
       bling_tipo, product_format, archived_at, catalog_status
     ) VALUES ($1,$2,$3,$4,$5,$6,$7,'P','S',$8,$9)
     RETURNING id::text AS id`,
    [
      fields.erpId, fields.sku, fields.name ?? 'Produto', fields.description ?? null,
      fields.ncm ?? null, fields.brand ?? null, fields.category ?? null,
      fields.archived ? new Date().toISOString() : null, fields.status ?? 'active',
    ]
  );
  return row.rows[0].id;
}

describe('fila e rotas de enriquecimento por IA', () => {
  let pool: DbPoolLike;
  const cookies = new Map<string, string>();
  const previousErp = process.env.ACTIVE_ERP;
  const erpCalls: Array<{ erpId: string; data: unknown }> = [];
  /** Produto como o Bling devolve no GET (descricaoCurta atual). */
  const erpProducts = new Map<string, { descricaoCurta?: string }>();
  const erpReads: string[] = [];
  let erpError: Error | null = null;

  const fakeResponse = {
    ncm: '85362000',
    ncmJustificativa: 'Protetor de surtos',
    descricaoComplementar: '<p>Descrição rica</p>',
    seoTitle: 'Protetor Contra Surtos DPS 150V',
    seoDescription: 'Protetor contra surtos DPS 150V. Proteja sua instalação — compre já!',
    tags: ['protetor de surto', 'dps 150v'],
    slug: 'protetor-surtos-dps-150v',
    suggestedName: 'Protetor Contra Surtos DPS 150V',
    nomeJustificativa: 'Padronizado',
    weight: 500,
    dimensions: '100x50x25',
    brand: 'JH',
    ean: null,
    atributosJustificativa: 'EAN não encontrado com segurança',
  };
  const fakeService = {
    enrichProduct: async (input: EnrichmentInput) => parseEnrichmentResponse(JSON.stringify(fakeResponse), input),
    suggestNcm: async () => ({ ncm: '85362000', justification: 'Protetor de surtos' }),
    generateRichDescription: async () => '<p>Descrição rica</p>',
    detectDuplicate: async () => ({ duplicate: false, justification: '' }),
    generateSeoMetadata: async () => ({
      tags: ['protetor de surto', 'dps 150v'],
      metaDescription: 'Protetor contra surtos DPS 150V. Proteja sua instalação — compre já!',
      slug: 'protetor-surtos-dps-150v',
    }),
    standardizeProductName: async () => ({ suggestedName: 'Protetor Contra Surtos DPS 150V', justification: 'Padronizado' }),
    suggestMissingAttributes: async () => ({
      weight: 500,
      dimensions: '100x50x25',
      brand: 'JH',
      ean: null,
      justification: 'EAN não encontrado com segurança',
    }),
  };

  beforeAll(async () => {
    const mem = newDb();
    mem.public.registerFunction({ name: 'gen_random_uuid', returns: DataType.uuid, impure: true, implementation: () => crypto.randomUUID() });
    mem.public.registerFunction({ name: 'trim', args: [DataType.text], returns: DataType.text, implementation: (v: string) => v?.trim() ?? '' });
    mem.public.registerFunction({ name: 'length', args: [DataType.text], returns: DataType.integer, implementation: (v: string) => v?.length ?? 0 });
    const pg = mem.adapters.createPg();
    pool = new pg.Pool() as unknown as DbPoolLike;
    setPool(pool);
    setRedis({ ping: async () => 'PONG', quit: async () => 'OK' });
    await runAllMigrationsUp({ stripPartitionClauseForMemDb: true });
    await loadConnectors();
    process.env.ACTIVE_ERP = 'test-ai-erp';
    registerErpConnector('test-ai-erp', () => ({
      id: 'test-ai-erp',
      updateProductData: async (erpId: string, data: { title?: string; description?: string; ncm?: string }) => {
        if (erpError) throw erpError;
        erpCalls.push({ erpId, data });
      },
      pullCatalogProduct: async (erpId: string) => {
        erpReads.push(erpId);
        return erpProducts.get(erpId) ?? { descricaoCurta: '' };
      },
    } as unknown as ErpConnector));
    for (const role of ['admin', 'operator'] as const) {
      const email = `ai-${role}@test.local`;
      await createUser({ email, name: role, password: 'Test-ai!2026', roles: [role], mustChangePassword: false });
      const login = await request(app).post('/auth/login').send({ email, password: 'Test-ai!2026' });
      const header = login.headers['set-cookie'];
      cookies.set(role, (Array.isArray(header) ? header[0] : header) ?? '');
    }
  });

  afterAll(async () => {
    setAiEnrichmentEnqueueForTests(null);
    if (previousErp === undefined) delete process.env.ACTIVE_ERP; else process.env.ACTIVE_ERP = previousErp;
    if (pool) await pool.end();
    setPool(null);
  });

  it('seleciona produtos sem NCM ou sem descrição, ignorando completos/arquivados e pendências', async () => {
    const complete = await insertProduct({ erpId: '900', sku: 'CMP-1', name: 'Completo', ncm: '12345678', description: '<p>x</p>' });
    await query(`UPDATE master_products SET seo_slug = 'completo' WHERE id = $1`, [complete]);
    // Já avaliado pela IA há 60 dias e sem nada faltando: nunca volta à fila.
    await query(
      `INSERT INTO ai_enrichment_suggestions (product_id, suggested_name, status, reviewed_at) VALUES ($1, 'X', 'approved', $2)`,
      [complete, new Date(Date.now() - 60 * 86_400_000).toISOString()]
    );
    // Falta NCM, mas teve sugestão revisada há 5 dias: o TTL de 30 dias segura.
    const recent = await insertProduct({ erpId: '905', sku: 'TTL-1', name: 'Revisado agora' });
    await query(
      `INSERT INTO ai_enrichment_suggestions (product_id, suggested_ncm, status, reviewed_at) VALUES ($1, '12345678', 'rejected', $2)`,
      [recent, new Date(Date.now() - 5 * 86_400_000).toISOString()]
    );
    // Falta NCM, mas a sugestão foi APROVADA ontem: o TTL também segura (caso do canary).
    const approvedRecently = await insertProduct({ erpId: '906', sku: 'TTL-2', name: 'Aprovado ontem' });
    await query(
      `INSERT INTO ai_enrichment_suggestions (product_id, suggested_slug, status, reviewed_at) VALUES ($1, 'aprovado-ontem', 'approved', $2)`,
      [approvedRecently, new Date(Date.now() - 1 * 86_400_000).toISOString()]
    );
    const missing = await insertProduct({ erpId: '901', sku: 'MIS-1', name: 'Sem dados' });
    await insertProduct({ erpId: '902', sku: 'ARQ-1', archived: true });
    await insertProduct({ erpId: '903', sku: 'INA-1', status: 'inactive' });
    const withPending = await insertProduct({ erpId: '904', sku: 'PEN-1' });
    await query(
      `INSERT INTO ai_enrichment_suggestions (product_id, suggested_ncm, status) VALUES ($1, '12345678', 'pending')`,
      [withPending]
    );

    const ids = await selectAiEnrichmentCandidates(50);
    expect(ids).toContain(missing);
    expect(ids).not.toContain(withPending);
    expect(ids).not.toContain(recent);
    expect(ids).not.toContain(approvedRecently);
    expect(ids).toHaveLength(1);
    // AI_BATCH_SIZE=0: nenhum candidato.
    expect(await selectAiEnrichmentCandidates(0)).toEqual([]);
  });

  it('o worker gera sugestão pendente só para os campos que faltam', async () => {
    const productId = await insertProduct({ erpId: '910', sku: 'JOB-1', name: 'Protetor' });
    const result = await processAiEnrichmentJob(productId, fakeService as never);
    expect(result.suggested).toBe(true);
    const rows = await query<{ suggested_ncm: string; suggested_description: string; status: string }>(
      `SELECT suggested_ncm, suggested_description, status FROM ai_enrichment_suggestions WHERE product_id = $1`,
      [productId]
    );
    expect(rows.rows[0]).toMatchObject({
      suggested_ncm: '85362000',
      suggested_description: '<p>Descrição rica</p>',
      status: 'pending',
    });
    // A curta (descricaoCurta, texto puro) sai junto, recortada da rica.
    const short = await query<{ suggested_short_description: string }>(
      `SELECT s.suggested_short_description FROM master_products mp
       JOIN ai_enrichment_suggestions s ON s.product_id = mp.id WHERE mp.erp_id = '910'`
    );
    expect(short.rows[0]?.suggested_short_description).toBe('Protetor. Descrição rica');
    // Segunda execução não duplica a sugestão pendente.
    const again = await processAiEnrichmentJob(productId, fakeService as never);
    expect(again.suggested).toBe(false);
    expect(again.suggestionId).toBe(result.suggestionId);
  });

  it('produto completo não gera sugestão: só a avaliação do nome é chamada', async () => {
    const productId = await insertProduct({
      erpId: '911', sku: 'JOB-2', name: 'Protetor Contra Surtos DPS 150V',
      ncm: '12345678', description: '<p>ok</p>', brand: 'JH',
    });
    await query(
      `UPDATE master_products
       SET keywords = '{dps,protetor}', meta_description = 'Protetor contra surtos com especificação completa',
           seo_slug = 'protetor-dps-150v', short_description = 'Protetor contra surtos DPS 150V para quadros elétricos.'
       WHERE id = $1`,
      [productId]
    );
    await query(
      `INSERT INTO product_variants (master_product_id, erp_sku, is_default, price, stock, net_weight, width, height, depth, ean, ean_status)
       VALUES ($1, 'JOB-2', true, 10, 5, 500, 100, 50, 25, '7891234567890', 'valid')`,
      [productId]
    );
    const requests: EnrichmentInput[] = [];
    const spy = {
      enrichProduct: async (input: EnrichmentInput) => {
        requests.push(input);
        return fakeService.enrichProduct(input);
      },
    };
    const result = await processAiEnrichmentJob(productId, spy as never);
    expect(result.suggested).toBe(false);
    // Uma chamada só, pedindo apenas o nome; já padronizado, nada é sugerido.
    expect(requests.map((input) => input.fields)).toEqual([['name']]);
  });

  it('1 chamada por produto: prefixo fixo no início, dados no fim; campo inválido vira null e o resto é aproveitado', async () => {
    const productId = await insertProduct({ erpId: '912', sku: 'JOB-3', name: 'Produto Falha' });
    const prompts: string[] = [];
    const client = {
      generate: async (prompt: string) => {
        prompts.push(prompt);
        return JSON.stringify({ ...fakeResponse, ncm: '12', ean: '123', dimensions: '10 por 20' });
      },
    };
    const result = await processAiEnrichmentJob(productId, new GeminiEnrichmentService(client as never));
    expect(result.suggested).toBe(true);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]!.startsWith(ENRICH_INSTRUCTIONS)).toBe(true);
    expect(prompts[0]!.endsWith('["ncm","description","seo","name","attributes"]')).toBe(true);
    const rows = await query<{
      suggested_ncm: string | null; suggested_name: string | null; suggested_tags: unknown;
      suggested_ean: string | null; suggested_dimensions: string | null; suggested_seo_title: string | null;
    }>(
      `SELECT suggested_ncm, suggested_name, suggested_tags, suggested_ean, suggested_dimensions, suggested_seo_title
       FROM ai_enrichment_suggestions WHERE product_id = $1`,
      [productId]
    );
    // NCM com 2 dígitos, EAN com 3 e dimensão fora de LxAxP viram null; nome, tags e seoTitle são aproveitados.
    expect(rows.rows[0]).toMatchObject({
      suggested_ncm: null,
      suggested_ean: null,
      suggested_dimensions: null,
      suggested_name: 'Protetor Contra Surtos DPS 150V',
      suggested_seo_title: 'Protetor Contra Surtos DPS 150V',
    });
    expect(rows.rows[0].suggested_tags).toBeTruthy();
  });

  it('rota de lote enfileira os candidatos e exige admin', async () => {
    expect((await request(app).post('/api/admin/ai/enrich-test-batch')).status).toBe(401);
    expect((await request(app).post('/api/admin/ai/enrich-test-batch').set('Cookie', cookies.get('operator')!)).status).toBe(403);

    const enqueued: string[] = [];
    setAiEnrichmentEnqueueForTests(async (id) => { enqueued.push(id); });
    const res = await request(app).post('/api/admin/ai/enrich-test-batch').set('Cookie', cookies.get('admin')!);
    expect(res.status).toBe(202);
    expect(res.body.queued).toBe(enqueued.length);
    expect(enqueued.length).toBeGreaterThan(0);
  });

  it('aprovar grava no ERP via conector e espelha no cadastro local', async () => {
    const productId = await insertProduct({ erpId: '920', sku: 'APR-1', name: 'Aprovar' });
    const { suggestionId } = await processAiEnrichmentJob(productId, fakeService as never);

    const before = erpCalls.length;
    const res = await request(app)
      .post(`/api/admin/ai/suggestions/${suggestionId}/approve`)
      .set('Cookie', cookies.get('admin')!);
    expect(res.status).toBe(200);
    expect(erpCalls.length).toBe(before + 1);
    expect(erpCalls[erpCalls.length - 1]).toMatchObject({
      erpId: '920',
      data: {
        ncm: '85362000',
        description: '<p>Descrição rica</p>',
        title: 'Protetor Contra Surtos DPS 150V',
        weight: 500,
        dimensions: '100x50x25',
        brand: 'JH',
      },
    });
    // SEO não existe no produto do Bling v3: fica só no HUB.
    const sent = erpCalls[erpCalls.length - 1].data as Record<string, unknown>;
    expect(sent).not.toHaveProperty('tags');
    expect(sent).not.toHaveProperty('slug');
    expect(sent).not.toHaveProperty('metaDescription');

    const mirror = await query<{ ncm: string; ncm_status: string; description: string; status: string }>(
      `SELECT mp.ncm, mp.ncm_status, mp.description, s.status
       FROM master_products mp, ai_enrichment_suggestions s
       WHERE mp.id = $1 AND s.id = $2`,
      [productId, suggestionId]
    );
    expect(mirror.rows[0]).toMatchObject({
      ncm: '85362000',
      ncm_status: 'valid',
      description: '<p>Descrição rica</p>',
      status: 'approved',
    });
  });

  // PROPOSTA (vermelho): pai "com variações" sem nenhuma variação no Bling é
  // recusado pelo ERP ("Obrigatório informar as variações do produto"). O HUB
  // detecta pelo snapshot local, não gasta cota e devolve um motivo acionável.
  it('pai com variações e zero variações no snapshot: recusa local, sem PATCH', async () => {
    const productId = await insertProduct({ erpId: '926', sku: 'VAR-0', name: 'Pai sem variações' });
    await query(
      `UPDATE master_products SET product_format = 'V', last_bling_snapshot = '{"formato":"V","variacoes":[]}'::jsonb WHERE id = $1`,
      [productId]
    );
    const { suggestionId } = await processAiEnrichmentJob(productId, fakeService as never);
    const before = erpCalls.length;
    const res = await request(app)
      .post(`/api/admin/ai/suggestions/${suggestionId}/approve`)
      .set('Cookie', cookies.get('admin')!);
    expect(res.status).toBe(422);
    expect(res.body.message).toContain('sem nenhuma variação no Bling');
    expect(erpCalls.length).toBe(before);
  });

  it('reenvio manda só a descrição (descricaoComplementar) e marca como resent', async () => {
    const productId = await insertProduct({ erpId: '927', sku: 'RSD-1', name: 'Reenvio' });
    const inserted = await query<{ id: string }>(
      `INSERT INTO ai_enrichment_suggestions (product_id, suggested_description, suggested_name, status, bling_sync_status)
       VALUES ($1, '<p>Descrição aprovada</p>', 'Nome já aplicado', 'approved', 'needs_resend') RETURNING id::text AS id`,
      [productId]
    );
    const id = inserted.rows[0].id;
    expect((await request(app).post('/api/admin/ai/resend-descriptions').set('Cookie', cookies.get('admin')!).send({})).status).toBe(400);

    const before = erpCalls.length;
    const res = await request(app)
      .post('/api/admin/ai/resend-descriptions')
      .set('Cookie', cookies.get('admin')!)
      .send({ ids: [id] });
    expect(res.status).toBe(202);
    expect(res.body.queued).toBe(1);
    expect(erpCalls.length).toBe(before + 1);
    expect(erpCalls[erpCalls.length - 1]).toEqual({ erpId: '927', data: { description: '<p>Descrição aprovada</p>' } });
    const row = await query<{ bling_sync_status: string }>(
      `SELECT bling_sync_status FROM ai_enrichment_suggestions WHERE suggested_description = '<p>Descrição aprovada</p>'`
    );
    expect(row.rows[0].bling_sync_status).toBe('resent');
  });

  it('reenvio de pai com variações vazio falha sem PATCH e sai de needs_resend (rejected_local)', async () => {
    const productId = await insertProduct({ erpId: '928', sku: 'RSD-V0', name: 'Pai vazio' });
    await query(
      `UPDATE master_products SET product_format = 'V', last_bling_snapshot = '{"formato":"V","variacoes":[]}'::jsonb WHERE id = $1`,
      [productId]
    );
    const inserted = await query<{ id: string }>(
      `INSERT INTO ai_enrichment_suggestions (product_id, suggested_description, status, bling_sync_status)
       VALUES ($1, '<p>Pai vazio desc</p>', 'approved', 'needs_resend') RETURNING id::text AS id`,
      [productId]
    );
    const before = erpCalls.length;
    const res = await request(app)
      .post('/api/admin/ai/resend-descriptions')
      .set('Cookie', cookies.get('admin')!)
      .send({ ids: [inserted.rows[0].id] });
    expect(res.status).toBe(202);
    expect(erpCalls.length).toBe(before);
    const status = await request(app)
      .get(`/api/admin/ai/approval-status?batchId=${res.body.batchId}`)
      .set('Cookie', cookies.get('admin')!);
    expect(status.body).toMatchObject({ running: false, failed: 1 });
    expect(status.body.errors[0].error).toContain('sem nenhuma variação no Bling');
    const row = await query<{ bling_sync_status: string }>(
      `SELECT bling_sync_status FROM ai_enrichment_suggestions WHERE suggested_description = '<p>Pai vazio desc</p>'`
    );
    // Formato quebrado não melhora com nova tentativa: sai da fila e libera a proteção do upsert.
    expect(row.rows[0].bling_sync_status).toBe('rejected_local');
  });

  it('produto com composição sem componentes: 422 local na aprovação e no reenvio, sem PATCH', async () => {
    const pendingProduct = await insertProduct({ erpId: '929', sku: 'KIT-E0', name: 'Kit sem componentes' });
    await query(
      `UPDATE master_products SET product_format = 'E', last_bling_snapshot = '{"formato":"E","estrutura":{"componentes":[]}}'::jsonb WHERE id = $1`,
      [pendingProduct]
    );
    const { suggestionId } = await processAiEnrichmentJob(pendingProduct, fakeService as never);
    const before = erpCalls.length;
    const approve = await request(app)
      .post(`/api/admin/ai/suggestions/${suggestionId}/approve`)
      .set('Cookie', cookies.get('admin')!);
    expect(approve.status).toBe(422);
    expect(approve.body.message).toContain('Produto com composição sem nenhum componente no Bling: corrija no Bling');

    const resendProduct = await insertProduct({ erpId: '930E', sku: 'KIT-E1', name: 'Kit sem estrutura' });
    await query(`UPDATE master_products SET last_bling_snapshot = '{"formato":"E"}'::jsonb WHERE id = $1`, [resendProduct]);
    const inserted = await query<{ id: string }>(
      `INSERT INTO ai_enrichment_suggestions (product_id, suggested_description, status, bling_sync_status)
       VALUES ($1, '<p>Kit desc</p>', 'approved', 'needs_resend') RETURNING id::text AS id`,
      [resendProduct]
    );
    await request(app).post('/api/admin/ai/resend-descriptions').set('Cookie', cookies.get('admin')!).send({ ids: [inserted.rows[0].id] });
    expect(erpCalls.length).toBe(before);
    const row = await query<{ bling_sync_status: string }>(
      `SELECT bling_sync_status FROM ai_enrichment_suggestions WHERE suggested_description = '<p>Kit desc</p>'`
    );
    expect(row.rows[0].bling_sync_status).toBe('rejected_local');
  });

  it('CSV de formato quebrado lista V sem variações e E sem componentes com o motivo', async () => {
    const csv = await request(app)
      .get('/api/admin/catalog/broken-format-products.csv')
      .set('Cookie', cookies.get('operator')!);
    expect(csv.status).toBe(200);
    expect(csv.headers['content-type']).toContain('text/csv');
    expect(csv.text).toContain('erp_id;sku;nome;formato;motivo');
    expect(csv.text).toContain('928;RSD-V0;Pai vazio;V;Com variações sem variações');
    expect(csv.text).toContain('929;KIT-E0;Kit sem componentes;E;Com composição sem componentes');
    expect(csv.text).toContain('930E;KIT-E1;Kit sem estrutura;E;Com composição sem componentes');
    // O caminho antigo continua servindo o mesmo arquivo.
    const legacy = await request(app).get('/api/admin/catalog/empty-variation-parents.csv').set('Cookie', cookies.get('operator')!);
    expect(legacy.text).toBe(csv.text);
  });

  it('Gemini 402 (crédito esgotado): o job para de chamar e o log claro sai no máximo 1 vez por minuto', async () => {
    const credit = new Error('{"error":{"code":402,"message":"Your prepayment credits are depleted.","status":"RESOURCE_EXHAUSTED"}}');
    expect(isGeminiCreditExhausted(credit)).toBe(true);
    expect(isGeminiCreditExhausted(new Error('{"error":{"code":429}}'))).toBe(false);

    const calls: string[] = [];
    const broke = { enrichProduct: async () => { calls.push('enrichProduct'); throw credit; } };
    const productId = await insertProduct({ erpId: '960', sku: 'G402-1', name: 'Sem crédito' });
    resetGeminiCreditLogForTests();
    const errorSpy = vi.spyOn(logger, 'error');
    try {
      const result = await processAiEnrichmentJob(productId, broke as never);
      expect(result.suggested).toBe(false);
      expect(calls).toEqual(['enrichProduct']);
      expect(errorSpy).toHaveBeenCalledWith(GEMINI_CREDIT_EXHAUSTED_MESSAGE, expect.objectContaining({ step: 'enrich', productsAffected: 1 }));

      // Dentro do mesmo minuto não repete; depois, um log com a contagem do intervalo.
      const now = Date.now();
      expect(reportGeminiCreditExhausted('p2', 'name', now + 1_000)).toBe(false);
      expect(reportGeminiCreditExhausted('p3', 'name', now + 61_000)).toBe(true);
      expect(errorSpy).toHaveBeenLastCalledWith(GEMINI_CREDIT_EXHAUSTED_MESSAGE, expect.objectContaining({ productsAffected: 2 }));
    } finally {
      errorSpy.mockRestore();
    }
  });

  describe('descrição curta (descricaoCurta)', () => {
    async function approvedWithDescription(erpId: string, sku: string, html: string): Promise<{ productId: string; suggestionId: string }> {
      const productId = await insertProduct({ erpId, sku, name: `Produto ${sku}` });
      const inserted = await query<{ id: string }>(
        `INSERT INTO ai_enrichment_suggestions (product_id, suggested_description, status, bling_sync_status)
         VALUES ($1, $2, 'approved', 'resent') RETURNING id::text AS id`,
        [productId, html]
      );
      return { productId, suggestionId: inserted.rows[0].id };
    }

    async function shortStatus(erpId: string): Promise<{ bling_short_sync_status: string | null; suggested_short_description: string | null }> {
      const rows = await query<{ bling_short_sync_status: string | null; suggested_short_description: string | null }>(
        `SELECT s.bling_short_sync_status, s.suggested_short_description
         FROM master_products mp JOIN ai_enrichment_suggestions s ON s.product_id = mp.id WHERE mp.erp_id = $1`,
        [erpId]
      );
      return rows.rows[0]!;
    }

    it('aprovar envia descricaoCurta só quando o produto não tem nenhuma', async () => {
      const withShort = await insertProduct({ erpId: '940', sku: 'CUR-1', name: 'Com curta' });
      await query(`UPDATE master_products SET short_description = 'Curta do cadastro original' WHERE id = $1`, [withShort]);
      const kept = await query<{ id: string }>(
        `INSERT INTO ai_enrichment_suggestions (product_id, suggested_description, suggested_short_description, status)
         VALUES ($1, '<p>Rica 940</p>', 'Curta sugerida 940 para o produto', 'pending') RETURNING id::text AS id`,
        [withShort]
      );
      expect((await request(app).post(`/api/admin/ai/suggestions/${kept.rows[0].id}/approve`).set('Cookie', cookies.get('admin')!)).status).toBe(200);
      expect(erpCalls[erpCalls.length - 1]).toEqual({ erpId: '940', data: { description: '<p>Rica 940</p>' } });
      expect((await shortStatus('940')).bling_short_sync_status).toBe('kept');

      const without = await insertProduct({ erpId: '941', sku: 'CUR-2', name: 'Sem curta' });
      const sent = await query<{ id: string }>(
        `INSERT INTO ai_enrichment_suggestions (product_id, suggested_description, suggested_short_description, status)
         VALUES ($1, '<p>Rica 941</p>', 'Curta sugerida 941 para o produto', 'pending') RETURNING id::text AS id`,
        [without]
      );
      expect((await request(app).post(`/api/admin/ai/suggestions/${sent.rows[0].id}/approve`).set('Cookie', cookies.get('admin')!)).status).toBe(200);
      expect(erpCalls[erpCalls.length - 1]).toEqual({
        erpId: '941',
        data: { description: '<p>Rica 941</p>', shortDescription: 'Curta sugerida 941 para o produto' },
      });
      const mirror = await query<{ short_description: string }>(`SELECT short_description FROM master_products WHERE erp_id = '941'`);
      expect(mirror.rows[0]?.short_description).toBe('Curta sugerida 941 para o produto');
    });

    it('reenvio da curta: grava só onde o Bling está vazio; curta existente é mantida', async () => {
      const html = (n: number) => `<p>Disjuntor bipolar ${n} com proteção contra sobrecarga para quadros residenciais.</p><ul><li>Bipolar</li></ul>`;
      // 1) Snapshot já tem curta → mantida sem chamar o Bling.
      const a = await approvedWithDescription('950', 'RSC-1', html(950));
      await query(`UPDATE master_products SET last_bling_snapshot = '{"descricaoCurta":"Curta no snapshot"}'::jsonb WHERE id = $1`, [a.productId]);
      // 2) Bling (GET) já tem curta → mantida e espelhada; sem PATCH.
      const b = await approvedWithDescription('951', 'RSC-2', html(951));
      erpProducts.set('951', { descricaoCurta: 'Curta escrita no Bling' });
      // 3) Vazio no Bling → PATCH só com descricaoCurta.
      const c = await approvedWithDescription('952', 'RSC-3', html(952));
      const expected = 'Disjuntor bipolar 952 com proteção contra sobrecarga para quadros residenciais. Bipolar.';

      expect((await request(app).post('/api/admin/ai/resend-short-descriptions').set('Cookie', cookies.get('admin')!).send({})).status).toBe(400);
      const callsBefore = erpCalls.length;
      const readsBefore = erpReads.length;
      const res = await request(app)
        .post('/api/admin/ai/resend-short-descriptions')
        .set('Cookie', cookies.get('admin')!)
        .send({ ids: [a.suggestionId, b.suggestionId, c.suggestionId] });
      expect(res.status).toBe(202);
      expect(res.body.queued).toBe(3);

      expect([...erpReads.slice(readsBefore)].sort()).toEqual(['951', '952']);
      expect(erpCalls.slice(callsBefore)).toEqual([{ erpId: '952', data: { shortDescription: expected } }]);
      expect((await shortStatus('950')).bling_short_sync_status).toBe('kept');
      expect((await shortStatus('951')).bling_short_sync_status).toBe('kept');
      expect(await shortStatus('952')).toMatchObject({ bling_short_sync_status: 'sent', suggested_short_description: expected });
      const mirrored = await query<{ erp_id: string; short_description: string }>(
        `SELECT erp_id, short_description FROM master_products WHERE erp_id IN ('951', '952') ORDER BY erp_id`
      );
      expect(mirrored.rows.map((row) => row.short_description)).toEqual(['Curta escrita no Bling', expected]);
      const status = await request(app).get(`/api/admin/ai/approval-status?batchId=${res.body.batchId}`).set('Cookie', cookies.get('admin')!);
      expect(status.body).toMatchObject({ total: 3, succeeded: 1, skipped: 2, failed: 0 });

      // Idempotente: nada pendente para esses três.
      const again = await request(app)
        .post('/api/admin/ai/resend-short-descriptions')
        .set('Cookie', cookies.get('admin')!)
        .send({ ids: [a.suggestionId, b.suggestionId, c.suggestionId] });
      expect(again.body.queued).toBe(0);
    });
  });

  it('aprovar espelha peso em kg e dimensões em cm (sugestão vem em g e mm)', async () => {
    const productId = await insertProduct({ erpId: '925', sku: 'UNI-1', name: 'Unidades' });
    await query(
      `INSERT INTO product_variants (master_product_id, erp_sku, is_default, price, stock) VALUES ($1, 'UNI-1', true, 10, 1)`,
      [productId]
    );
    const { suggestionId } = await processAiEnrichmentJob(productId, fakeService as never);
    const res = await request(app)
      .post(`/api/admin/ai/suggestions/${suggestionId}/approve`)
      .set('Cookie', cookies.get('admin')!);
    expect(res.status).toBe(200);
    const variant = await query<{ net_weight: string; width: string; height: string; depth: string }>(
      `SELECT net_weight::text, width::text, height::text, depth::text FROM product_variants WHERE erp_sku = 'UNI-1'`
    );
    // fakeService sugere 500 g e 100x50x25 mm → 0,5 kg e 10 × 5 × 2,5 cm (mesma unidade do Bling).
    expect(Number(variant.rows[0].net_weight)).toBe(0.5);
    expect(Number(variant.rows[0].width)).toBe(10);
    expect(Number(variant.rows[0].height)).toBe(5);
    expect(Number(variant.rows[0].depth)).toBe(2.5);
  });

  it('Redis indisponível na aprovação devolve 503 amigável e mantém pendente', async () => {
    const productId = await insertProduct({ erpId: '921', sku: 'APR-2', name: 'Cota' });
    const { suggestionId } = await processAiEnrichmentJob(productId, fakeService as never);
    erpError = new Error('bling_rate_limiter_unavailable');
    try {
      const res = await request(app)
        .post(`/api/admin/ai/suggestions/${suggestionId}/approve`)
        .set('Cookie', cookies.get('admin')!);
      expect(res.status).toBe(503);
      expect(res.body.message).toContain('proteção de cota');
    } finally {
      erpError = null;
    }
    const status = await query<{ status: string }>(
      `SELECT status FROM ai_enrichment_suggestions WHERE id = $1`, [suggestionId]
    );
    expect(status.rows[0].status).toBe('pending');
  });

  it('rejeitar só muda o status e nunca chama o ERP', async () => {
    const productId = await insertProduct({ erpId: '922', sku: 'REJ-1', name: 'Rejeitar' });
    const { suggestionId } = await processAiEnrichmentJob(productId, fakeService as never);
    const before = erpCalls.length;
    const res = await request(app)
      .post(`/api/admin/ai/suggestions/${suggestionId}/reject`)
      .set('Cookie', cookies.get('admin')!);
    expect(res.status).toBe(200);
    expect(erpCalls.length).toBe(before);
    const status = await query<{ status: string }>(
      `SELECT status FROM ai_enrichment_suggestions WHERE id = $1`, [suggestionId]
    );
    expect(status.rows[0].status).toBe('rejected');
  });

  it('aprovação em lote aceita ids, processa em background e reporta o progresso', async () => {
    const ids: string[] = [];
    for (const [suffix, erpId] of [['A', '930'], ['B', '931']] as const) {
      const productId = await insertProduct({ erpId, sku: `BAT-${suffix}` });
      const { suggestionId } = await processAiEnrichmentJob(productId, fakeService as never);
      ids.push(suggestionId!);
    }
    const res = await request(app)
      .post('/api/admin/ai/suggestions/approve-batch')
      .set('Cookie', cookies.get('admin')!)
      .send({ ids });
    expect(res.status).toBe(202);
    expect(res.body.queued).toBe(2);

    const status = await request(app)
      .get(`/api/admin/ai/approval-status?batchId=${res.body.batchId}`)
      .set('Cookie', cookies.get('admin')!);
    expect(status.status).toBe(200);
    // VITEST processa os itens na hora — o lote já sai fechado.
    expect(status.body).toMatchObject({ running: false, total: 2, processed: 2, succeeded: 2, failed: 0 });
  });

  it('approveAll por aba enfileira só os pendentes daquela categoria', async () => {
    const withNcm = await insertProduct({ erpId: '932', sku: 'ALL-1' });
    const seoOnly = await insertProduct({ erpId: '933', sku: 'ALL-2', name: 'Produto SEO', ncm: '12345678', description: '<p>x</p>' });
    await query(
      `INSERT INTO ai_enrichment_suggestions (product_id, suggested_ncm, status) VALUES ($1, '87654321', 'pending')`,
      [withNcm]
    );
    await query(
      `INSERT INTO ai_enrichment_suggestions (product_id, suggested_slug, status) VALUES ($1, 'produto-seo-x', 'pending')`,
      [seoOnly]
    );
    const res = await request(app)
      .post('/api/admin/ai/suggestions/approve-batch')
      .set('Cookie', cookies.get('admin')!)
      .send({ approveAll: true, tab: 'fiscal' });
    expect(res.status).toBe(202);
    expect(res.body.queued).toBeGreaterThanOrEqual(1);

    const depois = await query<{ status: string }>(
      `SELECT status FROM ai_enrichment_suggestions WHERE suggested_ncm = '87654321'`,
      []
    );
    const restante = await query<{ status: string }>(
      `SELECT status FROM ai_enrichment_suggestions WHERE suggested_slug = 'produto-seo-x'`,
      []
    );
    // Fiscal aprovada; a da aba SEO continua pendente — approveAll respeitou o filtro.
    expect(depois.rows[0].status).toBe('approved');
    expect(restante.rows[0].status).toBe('pending');
  });

  it('aprovação em lote deduplica: segunda execução com o mesmo id não repete PATCH', async () => {
    const productId = await insertProduct({ erpId: '934', sku: 'DED-1' });
    const { suggestionId } = await processAiEnrichmentJob(productId, fakeService as never);
    const first = await request(app)
      .post('/api/admin/ai/suggestions/approve-batch')
      .set('Cookie', cookies.get('admin')!)
      .send({ ids: [suggestionId!] });
    expect(first.body.queued).toBe(1);
    const before = erpCalls.length;
    const second = await request(app)
      .post('/api/admin/ai/suggestions/approve-batch')
      .set('Cookie', cookies.get('admin')!)
      .send({ ids: [suggestionId!] });
    expect(second.status).toBe(202);
    expect(second.body.queued).toBe(0);
    expect(second.body.skipped).toBe(1);
    expect(erpCalls.length).toBe(before);
  });

  it('4xx do Bling na aprovação → sugestão blocked, produto vai p/ Cadastro Quebrado; sync novo desbloqueia', async () => {
    erpError = new ErpRejectedError('GTIN/EAN inválido, motivo: Dígito verificador inválido para o formato GTIN/EAN-13', 422);
    try {
      const productId = await insertProduct({ erpId: '980', sku: 'BLK-1' });
      const { suggestionId } = await processAiEnrichmentJob(productId, fakeService as never);
      const res = await request(app)
        .post('/api/admin/ai/suggestions/approve-batch')
        .set('Cookie', cookies.get('admin')!)
        .send({ ids: [suggestionId!] });
      expect(res.body.queued).toBe(1);

      const s = await query<{ status: string; blocked_reason: string }>(
        `SELECT status, blocked_reason FROM ai_enrichment_suggestions WHERE id::text = $1`,
        [suggestionId!]
      );
      expect(s.rows[0].status).toBe('blocked');
      expect(s.rows[0].blocked_reason).toContain('GTIN/EAN');

      // Sai da lista/contadores da Aprovação IA e aparece na aba de quebrados.
      const approval = await request(app)
        .get('/api/admin/ai/suggestions?status=pending&tab=name')
        .set('Cookie', cookies.get('admin')!);
      expect(approval.body.items.map((item: { erp_id: string }) => item.erp_id)).not.toContain('980');

      const broken = await request(app)
        .get('/api/admin/catalog/broken-format-products?pageSize=200')
        .set('Cookie', cookies.get('admin')!);
      const row = broken.body.items.find((item: { erpId: string }) => item.erpId === '980');
      expect(row).toMatchObject({ reason: 'erro_erp', blingStatus: 'active' });
      expect(row.reasonLabel).toContain('GTIN/EAN');

      // Sync traz cadastro novo (erp_snapshot_at > blocked_at) → volta a pending.
      await query(`UPDATE master_products SET erp_snapshot_at = now() + interval '1 hour' WHERE id::text = $1`, [productId]);
      (await import('../services/broken-format.service.js')).invalidateBrokenFormatCache();
      const broken2 = await request(app)
        .get('/api/admin/catalog/broken-format-products?pageSize=200')
        .set('Cookie', cookies.get('admin')!);
      expect(broken2.body.items.some((item: { erpId: string }) => item.erpId === '980')).toBe(false);
      const s2 = await query<{ status: string }>(
        `SELECT status FROM ai_enrichment_suggestions WHERE id::text = $1`,
        [suggestionId!]
      );
      expect(s2.rows[0].status).toBe('pending');
    } finally {
      erpError = null;
    }
  });

  it('5xx do Bling na aprovação não bloqueia: a sugestão continua pending', async () => {
    erpError = new ErpRejectedError('Um erro interno aconteceu enquanto processávamos sua requisição.', 500);
    try {
      const productId = await insertProduct({ erpId: '981', sku: 'BLK-2' });
      const { suggestionId } = await processAiEnrichmentJob(productId, fakeService as never);
      await request(app)
        .post('/api/admin/ai/suggestions/approve-batch')
        .set('Cookie', cookies.get('admin')!)
        .send({ ids: [suggestionId!] });
      const s = await query<{ status: string }>(
        `SELECT status FROM ai_enrichment_suggestions WHERE id::text = $1`,
        [suggestionId!]
      );
      expect(s.rows[0].status).toBe('pending');
      const broken = await request(app)
        .get('/api/admin/catalog/broken-format-products?pageSize=200')
        .set('Cookie', cookies.get('admin')!);
      expect(broken.body.items.some((item: { erpId: string }) => item.erpId === '981')).toBe(false);
    } finally {
      erpError = null;
    }
  });
});
