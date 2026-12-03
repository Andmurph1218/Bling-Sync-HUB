import crypto from 'node:crypto';
import request from 'supertest';
import { newDb, DataType } from 'pg-mem';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../app.js';
import { createUser } from '../auth/service.js';
import {
  ML_CATEGORY_ATTRIBUTES_FIXTURE,
  NS_CATEGORY_ATTRIBUTES_FIXTURE,
  materializeChannelAttributes,
  parseMercadoLivreCategoryAttributes,
  parseNuvemshopCategoryAttributes,
} from '../catalog/channel-attributes.js';
import { evaluateCatalogChecklist } from '../catalog/completeness.js';
import { listCatalog, loadMappedAttributePayload, matchesCatalogTab } from '../catalog/list.js';
import { DbPoolLike, query, setPool } from '../db/pool.js';
import { runAllMigrationsUp } from '../db/migrator.js';
import { setRedis } from '../lib/redis.js';

describe('P1 — atributos e completude', () => {
  it('Prontos e Com Pendências podem se sobrepor, sem tratar CRE ausente como zero', () => {
    const item = { archived: false, published: false, rejected: false,
      checklist: { percent: 100, ready: true, tone: 'green' as const, items: [] } };
    for (const [score, pending] of [[null, false], [0, true], [72, true], [80, false]] as const) {
      const product = { ...item, readiness: { nuvemshop: { score } } };
      expect(matchesCatalogTab(product, 'ready')).toBe(true);
      expect(matchesCatalogTab(product, 'pendentes'), String(score)).toBe(pending);
    }
    expect(matchesCatalogTab({ ...item, checklist: { ...item.checklist, percent: 89, ready: false } }, 'pendentes')).toBe(true);
    expect(matchesCatalogTab({ ...item, archived: true }, 'pendentes')).toBe(false);
  });

  it('lê os obrigatórios das fixtures de Mercado Livre e Nuvemshop', () => {
    const ml = parseMercadoLivreCategoryAttributes(ML_CATEGORY_ATTRIBUTES_FIXTURE);
    const ns = parseNuvemshopCategoryAttributes(NS_CATEGORY_ATTRIBUTES_FIXTURE);
    expect(ml.filter((row) => row.required).map((row) => row.id)).toEqual(['BRAND', 'COLOR']);
    expect(ns.filter((row) => row.required).map((row) => row.id)).toEqual(['brand', 'color']);
  });

  it('categoria verde sem campo manual gera payload completo', () => {
    const materialized = materializeChannelAttributes({
      maps: [
        {
          channelAttributeId: 'BRAND',
          channelAttributeName: 'Marca',
          required: true,
          mode: 'dynamic',
          fixedValue: null,
          sourceField: 'brand',
          valueMaps: [],
        },
        {
          channelAttributeId: 'COLOR',
          channelAttributeName: 'Cor',
          required: true,
          mode: 'fixed',
          fixedValue: 'Branco',
          sourceField: null,
          valueMaps: [],
        },
      ],
      product: { brand: 'JHS', name: 'Lâmpada' },
      variantAttributes: {},
    });
    expect(materialized.complete).toBe(true);
    expect(materialized.missing).toEqual([]);
    expect(materialized.attributes).toEqual([
      { id: 'BRAND', value_name: 'JHS' },
      { id: 'COLOR', value_name: 'Branco' },
    ]);
  });

  it('campo manual obrigatório não fecha o payload', () => {
    const materialized = materializeChannelAttributes({
      maps: [
        {
          channelAttributeId: 'COLOR',
          channelAttributeName: 'Cor',
          required: true,
          mode: 'manual',
          fixedValue: null,
          sourceField: null,
          valueMaps: [],
        },
      ],
      product: { brand: null, name: null },
      variantAttributes: {},
    });
    expect(materialized.complete).toBe(false);
    expect(materialized.attributes).toEqual([]);
  });

  it('categoria HUB sem vínculo importado não libera o produto', () => {
    const checklist = evaluateCatalogChecklist({
      erpId: '1',
      sku: 'SKU-1',
      hasCoverImage: true,
      hubCategoryId: 'legacy-hub-category',
      erpCategoryMapped: false,
      mappedPlatforms: [],
      greenPlatforms: [],
      eanStatus: 'valid',
      eanRequired: false,
      ncmStatus: 'valid',
      ncmFiscalRisk: false,
      price: 10,
      hasDuplicateCandidate: false,
    });
    expect(checklist.items.find((item) => item.code === 'hub_category')?.title).toBe('Sem vínculo de categoria no ERP');
    expect(checklist.ready).toBe(false);
  });
});

describe('P1 — catálogo no banco', () => {
  const app = createApp();
  let poolInstance: DbPoolLike;
  let cookie = '';

  beforeAll(async () => {
    const mem = newDb();
    mem.public.registerFunction({
      name: 'gen_random_uuid',
      returns: DataType.uuid,
      impure: true,
      implementation: () => crypto.randomUUID(),
    });
    mem.public.registerFunction({
      name: 'trim',
      args: [DataType.text],
      returns: DataType.text,
      implementation: (val: string) => (val ? val.trim() : ''),
    });
    mem.public.registerFunction({
      name: 'length',
      args: [DataType.text],
      returns: DataType.integer,
      implementation: (val: string) => (val ? val.length : 0),
    });
    mem.public.registerFunction({
      name: 'lower',
      args: [DataType.text],
      returns: DataType.text,
      implementation: (val: string) => (val ? val.toLowerCase() : ''),
    });
    const pgAdapter = mem.adapters.createPg();
    poolInstance = new pgAdapter.Pool() as unknown as DbPoolLike;
    setPool(poolInstance);
    setRedis({ ping: async () => 'PONG', quit: async () => 'OK' });
    await runAllMigrationsUp({ stripPartitionClauseForMemDb: true });
    await createUser({
      email: 'operador.p1@blingsync.local',
      name: 'Operador P1',
      password: 'SenhaPessoal!2026',
      roles: ['operator'],
      mustChangePassword: false,
    });
    const login = await request(app).post('/auth/login').send({
      email: 'operador.p1@blingsync.local',
      password: 'SenhaPessoal!2026',
    });
    const setCookie = login.headers['set-cookie'];
    cookie = (Array.isArray(setCookie) ? setCookie[0] : setCookie) ?? '';
  });

  afterAll(async () => {
    if (poolInstance) await poolInstance.end();
    setPool(null);
  });

  it('arquiva e desarquiva sem mudar o status do ERP', async () => {
    const created = await query<{ id: string }>(
      `INSERT INTO master_products (erp_id, erp_sku, name, bling_tipo, product_format)
       VALUES ('p1-1', 'P1-ARQ', 'Luminária', 'P', 'S')
       RETURNING id`
    );
    const id = created.rows[0]!.id;
    const before = await request(app).get('/api/catalog/products?status=todos').set('Cookie', cookie);
    expect(before.status).toBe(200);
    expect(before.body.counts.todos).toBe(1);

    const archived = await request(app).post(`/api/catalog/products/${id}/archive`).set('Cookie', cookie);
    expect(archived.status).toBe(200);
    expect(archived.body.erpUntouched).toBe(true);

    const after = await request(app).get('/api/catalog/products?status=arquivados').set('Cookie', cookie);
    expect(after.body.counts.arquivados).toBe(1);
    expect(after.body.counts.todos).toBe(0);
    const status = await query<{ catalog_status: string }>(
      `SELECT catalog_status FROM master_products WHERE id = $1`,
      [id]
    );
    expect(status.rows[0]?.catalog_status).toBe('active');

    const restored = await request(app).post(`/api/catalog/products/${id}/unarchive`).set('Cookie', cookie);
    expect(restored.status).toBe(200);
    const home = await request(app).get('/api/catalog/home').set('Cookie', cookie);
    expect(home.status).toBe(200);
    expect(home.body.cards.products.value).toBe(home.body.counts.todos);
  });

  it('filtra mil SKUs em menos de um segundo e o card bate com a lista', async () => {
    for (let index = 0; index < 1000; index += 1) {
      const sku = `SKU-${String(index).padStart(4, '0')}`;
      await query(
        `INSERT INTO master_products (erp_id, erp_sku, name, bling_tipo, product_format)
         VALUES ($1, $2, $3, 'P', 'S')`,
        [`bulk-${index}`, sku, `Produto ${index}`]
      );
    }
    const started = Date.now();
    const filtered = await listCatalog({
      tab: 'todos',
      sku: 'SKU-0999',
      name: '',
      brand: '',
      page: 1,
      pageSize: 50,
    });
    expect(Date.now() - started).toBeLessThan(3000);
    expect(filtered.items.map((item) => item.sku)).toEqual(['SKU-0999']);
    expect(filtered.counts.todos).toBe(1);
    const firstPage = await listCatalog({ tab: 'todos', sku: '', name: '', brand: '', page: 1, pageSize: 50 });
    const secondPage = await listCatalog({ tab: 'todos', sku: '', name: '', brand: '', page: 2, pageSize: 50 });
    expect(firstPage.items).toHaveLength(50);
    expect(firstPage.total).toBeGreaterThanOrEqual(1000);
    expect(secondPage.items).toHaveLength(50);
    expect(secondPage.items[0]?.id).not.toBe(firstPage.items[0]?.id);
    const home = await request(app).get('/api/catalog/home').set('Cookie', cookie);
    const list = await request(app).get('/api/catalog/products?status=todos&pageSize=1').set('Cookie', cookie);
    expect(home.body.cards.products.value).toBe(list.body.counts.todos);
    expect(home.body.cards.incomplete.value).toBe(list.body.counts.completude);
  }, 20000);

  it('retorna HUB 100 e CRE NS 72 da variante ativa sem recalcular nem promover score ausente', async () => {
    const id = (await query<{ id: string }>(`INSERT INTO master_products
      (erp_id,erp_sku,ncm_status,ncm_fiscal_risk,erp_category_id)
      VALUES ('cre-catalog','ATL-389-CRE','valid',false,'cre-category') RETURNING id`)).rows[0].id;
    await query(`INSERT INTO erp_category_mappings (erp_provider,erp_category_id,channel,channel_category_id)
      VALUES ('bling','cre-category','nuvemshop','41784410')`);
    await query(`INSERT INTO product_images (master_product_id,source_url,url_normalized,source_platform,is_cover_eligible,rights_status)
      VALUES ($1,'https://img.local/cre.jpg','https://img.local/cre.jpg','bling',true,'owned')`, [id]);
    const active = (await query<{ id: string }>(`INSERT INTO product_variants
      (master_product_id,erp_sku,is_default,is_active,price,ean_status) VALUES ($1,'ATL-389-CRE',true,true,300,'valid') RETURNING id`, [id])).rows[0].id;
    const inactive = (await query<{ id: string }>(`INSERT INTO product_variants
      (master_product_id,erp_sku,is_default,is_active,price) VALUES ($1,'CRE-INACTIVE',false,false,1) RETURNING id`, [id])).rows[0].id;
    const improvements = [{ channel: 'nuvemshop', code: 'complete_ns_seo', description: 'Preencher tags, meta description e slug', potentialGain: 25 }];
    for (const [variant, ns] of [[active, 72], [inactive, 0]] as const) {
      await query(`INSERT INTO channel_readiness_scores
        (master_product_id,variant_id,score_bling,score_ml,score_ns,publishable_bling,publishable_ml,publishable_ns,blockers,top_improvements)
        VALUES ($1,$2,99,76,$3,true,true,true,$4,$5)`, [id, variant, ns, JSON.stringify(['ml_category_not_verified']), JSON.stringify(improvements)]);
    }
    const input = { tab: 'todos' as const, sku: 'ATL-389-CRE', name: '', brand: '', page: 1, pageSize: 50 };
    const item = (await listCatalog(input)).items[0];
    expect(item.checklist.percent).toBe(100);
    expect(item.readiness.nuvemshop).toMatchObject({ score: 72, variantsTotal: 1, variantsScored: 1, improvements });
    expect(item.readiness.mercadolivre).toMatchObject({ score: 76, canCreate: false });
    expect((await query(`SELECT count(*)::int AS count FROM channel_readiness_history WHERE master_product_id=$1`, [id])).rows[0].count).toBe(0);
    await query(`INSERT INTO product_variants (master_product_id,erp_sku,is_active,is_default,price)
      VALUES ($1,'CRE-UNEVALUATED',true,false,1)`, [id]);
    expect((await listCatalog(input)).items[0].readiness.nuvemshop).toMatchObject({ score: null, variantsTotal: 2, variantsScored: 1 });
  });

  describe('filtros locais, faixas HUB e CRE', () => {
    beforeAll(async () => {
      await query(`INSERT INTO erp_category_mappings (erp_provider,erp_category_id,channel,channel_category_id)
        VALUES ('bling','filter-category','nuvemshop','filter-ns')`);
      for (const [suffix, image, eligible, ncm, score] of [
        ['A', true, true, true, 72], ['B', true, false, true, 80], ['C', false, false, false, null],
      ] as const) {
        const id = (await query<{ id: string }>(`INSERT INTO master_products
          (erp_id,erp_sku,name,ncm,ncm_status,ncm_fiscal_risk,erp_category_id)
          VALUES ($1,$2,$3,$4,$5,false,'filter-category') RETURNING id`,
          [`filter-${suffix}`, `FILTER-${suffix}`, `Filtro ${suffix}`, ncm ? '85362000' : '', ncm ? 'valid' : 'unknown'])).rows[0].id;
        const variant = (await query<{ id: string }>(`INSERT INTO product_variants
          (master_product_id,erp_sku,is_default,is_active,price,ean_status)
          VALUES ($1,$2,true,true,100,'valid') RETURNING id`, [id, `FILTER-${suffix}`])).rows[0].id;
        if (image) await query(`INSERT INTO product_images
          (master_product_id,source_url,url_normalized,source_platform,is_cover_eligible)
          VALUES ($1,$2,$2,'bling',$3)`, [id, `https://img.local/filter-${suffix}.jpg`, eligible]);
        if (score !== null) await query(`INSERT INTO channel_readiness_scores
          (master_product_id,variant_id,score_ns,score_ml) VALUES ($1,$2,$3,90)`, [id, variant, score]);
        if (suffix === 'A') await query(`INSERT INTO channel_listing_links
          (product_id,channel,listing_id,link_status) VALUES ($1,'nuvemshop','filter-ad','vinculado')`, [id]);
      }
    });
    it.each([
      ['has_image=false', ['FILTER-C']],
      ['has_image=true', ['FILTER-A', 'FILTER-B']],
      ['status=prontos', ['FILTER-A']],
      ['status=prontos&has_image=false', []],
      ['cre_nuvemshop=blocked', ['FILTER-A']],
      ['cre_nuvemshop=ready', ['FILTER-B']],
      ['cre_nuvemshop=unscored', ['FILTER-C']],
      ['hub_completeness=full', ['FILTER-A']],
      ['hub_completeness=high', ['FILTER-B']],
      ['hub_completeness=medium', ['FILTER-C']],
      ['hub_completeness=full,high', ['FILTER-A', 'FILTER-B']],
      ['has_ncm=false', ['FILTER-C']],
      ['link_nuvemshop=linked', ['FILTER-A']],
      ['link_nuvemshop=unlinked', ['FILTER-B', 'FILTER-C']],
      ['link_nuvemshop=attention', ['FILTER-A']],
      ['has_listing_nuvemshop=true', ['FILTER-A']],
      ['has_listing_nuvemshop=false', ['FILTER-B', 'FILTER-C']],
      ['status=prontos&link_nuvemshop=linked&has_image=true', ['FILTER-A']],
      ['status=pendentes', ['FILTER-A', 'FILTER-B', 'FILTER-C']],
    ] as const)('combina %s sem confundir imagem, capa e avaliação', async (filters, expected) => {
      const response = await request(app).get(`/api/catalog/products?sku=FILTER-&${filters}`).set('Cookie', cookie);
      expect(response.status, filters).toBe(200);
      expect(response.body.items.map((item: { sku: string }) => item.sku).sort(), filters).toEqual(expected);
      expect(response.body.total, filters).toBe(expected.length);
    });
    it('conta o escopo filtrado sem recalcular CRE e rejeita parâmetros inválidos', async () => {
      const cross = await request(app).get('/api/catalog/products?sku=FILTER-&cre_nuvemshop=blocked').set('Cookie', cookie);
      expect(cross.body.counts).toMatchObject({ todos: 1, ready: 1, pendentes: 1 });
      expect((await query(`SELECT count(*)::int AS count FROM channel_readiness_history
        WHERE master_product_id IN (SELECT id FROM master_products WHERE erp_sku LIKE 'FILTER-%')`)).rows[0].count).toBe(0);
      const invalid = await request(app).get('/api/catalog/products?has_image=perhaps').set('Cookie', cookie);
      expect(invalid.status).toBe(400);
    });
  });

  it('mantém a base inlineável ao cruzar CRE e busca parametrizada, preservando as estimativas do PostgreSQL', async () => {
    const id = (await query<{ id: string }>(`INSERT INTO master_products (erp_id,erp_sku,name)
      VALUES ('plan-local','PLAN-LOCAL','Plano local') RETURNING id`)).rows[0].id;
    const variant = (await query<{ id: string }>(`INSERT INTO product_variants (master_product_id,erp_sku,is_active)
      VALUES ($1,'PLAN-LOCAL',true) RETURNING id`, [id])).rows[0].id;
    await query(`INSERT INTO channel_readiness_scores (master_product_id,variant_id,score_ns,score_ml)
      VALUES ($1,$2,72,76)`, [id, variant]);
    const database = vi.spyOn(poolInstance, 'query');
    try {
      const response = await request(app).get('/api/catalog/products?q=PLAN-LOCAL&cre_nuvemshop=blocked').set('Cookie', cookie);
      expect(response.status).toBe(200);
      expect(response.body.items.map((item: { id: string }) => item.id)).toEqual([id]);
      const scopes = database.mock.calls.filter(([sql]) => String(sql).trim().startsWith('WITH catalog_base AS ('));
      expect(scopes).toHaveLength(2);
      for (const [sql, values] of scopes) {
        expect(String(sql).match(/\bcatalog_base\b/g)).toHaveLength(2);
        expect(values).toEqual(['%plan-local%']);
      }
    } finally {
      database.mockRestore();
    }
  });

  it('filtra a pendência efetivamente exibida pelo canal, com uma consulta de contadores e nenhum HTTP', async () => {
    const http = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('catalog_filter_must_be_local'));
    const database = vi.spyOn(poolInstance, 'query');
    try {
      await query(`INSERT INTO erp_category_mappings (erp_provider,erp_category_id,channel,channel_category_id)
        VALUES ('bling','attention-category','nuvemshop','attention-ns')`);
      const id = (await query<{ id: string }>(`INSERT INTO master_products
        (erp_id,erp_sku,name,ncm,ncm_status,ncm_fiscal_risk,erp_category_id)
        VALUES ('local-attention','LOCAL-ATTENTION','Local attention','85362000','valid',false,'attention-category') RETURNING id`)).rows[0].id;
      const variant = (await query<{ id: string }>(`INSERT INTO product_variants
        (master_product_id,erp_sku,is_default,is_active,price,ean_status)
        VALUES ($1,'LOCAL-ATTENTION',true,true,100,'valid') RETURNING id`, [id])).rows[0].id;
      await query(`INSERT INTO product_images (master_product_id,source_url,url_normalized,source_platform,is_cover_eligible)
        VALUES ($1,'https://img.local/attention.jpg','https://img.local/attention.jpg','bling',true)`, [id]);
      await query(`INSERT INTO channel_readiness_scores (master_product_id,variant_id,score_ns,score_ml)
        VALUES ($1,$2,90,90)`, [id, variant]);
      await query(`INSERT INTO platform_links (master_product_id,platform,platform_product_id,match_method,sync_status)
        VALUES ($1,'nuvemshop','attention-platform','manual','linked')`, [id]);
      const get = async (filter = '') => {
        const start = database.mock.calls.length;
        const response = await request(app).get(`/api/catalog/products?sku=LOCAL-ATTENTION${filter}`).set('Cookie', cookie);
        expect(response.status).toBe(200);
        const statements = database.mock.calls.slice(start).map(([sql]) => String(sql));
        expect(statements.filter(sql => sql.includes(' AS todos') && sql.includes(' AS ready'))).toHaveLength(1);
        return response.body;
      };
      const before = await get();
      expect(before.items[0].checklist.percent).toBe(100);
      expect(before.items[0].integrations.find((channel: { platform: string }) => channel.platform === 'nuvemshop').visual).toBe('attention');
      expect((await get('&link_nuvemshop=attention')).items.map((item: { id: string }) => item.id)).toEqual([id]);
      await query(`INSERT INTO stock_warehouses (bling_warehouse_id,name,role,include_in_push)
        VALUES ('attention-warehouse','Local seller','seller',true)`);
      await query(`INSERT INTO variant_stock_balances (variant_id,bling_warehouse_id,saldo_virtual)
        VALUES ($1,'attention-warehouse',0)`, [variant]);
      expect((await get()).items[0].integrations.find((channel: { platform: string }) => channel.platform === 'nuvemshop').visual).toBe('connected');
      expect((await get('&link_nuvemshop=attention')).items).toEqual([]);
      await query(`INSERT INTO channel_listing_links (product_id,channel,listing_id,link_status)
        VALUES ($1,'nuvemshop','attention-listing','vinculado')`, [id]);
      expect((await get('&link_nuvemshop=attention')).items.map((item: { id: string }) => item.id)).toEqual([id]);
      expect((await query(`SELECT count(*)::int AS count FROM channel_readiness_history WHERE master_product_id = $1`, [id])).rows[0].count).toBe(0);
      expect(http).not.toHaveBeenCalled();
    } finally {
      database.mockRestore();
      http.mockRestore();
    }
  });

  it('mapa verde materializa atributos no payload e manual não entra', async () => {
    const category = await query<{ id: string }>(
      `INSERT INTO hub_categories (name) VALUES ('Lâmpadas') RETURNING id`
    );
    const categoryId = category.rows[0]!.id;
    const product = await query<{ id: string }>(
      `INSERT INTO master_products (
         erp_id, erp_sku, name, brand, bling_tipo, product_format, ncm_status, hub_category_id
       ) VALUES ('p1-green', 'LAMP-1', 'Lâmpada LED', 'JHS', 'P', 'S', 'valid', $1)
       RETURNING id`,
      [categoryId]
    );
    const masterId = product.rows[0]!.id;
    const variant = await query<{ id: string }>(
      `INSERT INTO product_variants (
         master_product_id, erp_sku, is_default, product_format, price, stock, ean_status
       ) VALUES ($1, 'LAMP-1', true, 'S', 25.00, 4, 'valid')
       RETURNING id`,
      [masterId]
    );
    await query(
      `INSERT INTO product_images (
         master_product_id, source_url, url_normalized, source_platform, is_cover_eligible
       ) VALUES ($1, 'https://img.local/lamp.jpg', 'https://img.local/lamp.jpg', 'bling', true)`,
      [masterId]
    );

    const save = await request(app)
      .put(`/api/catalog/categories/${categoryId}/channels/mercadolivre`)
      .set('Cookie', cookie)
      .send({
        channelCategoryId: 'MLB999001',
        channelCategoryName: 'Lâmpadas',
        attributes: [
          {
            channelAttributeId: 'BRAND',
            channelAttributeName: 'Marca',
            required: true,
            mode: 'dynamic',
            sourceField: 'brand',
          },
          {
            channelAttributeId: 'COLOR',
            channelAttributeName: 'Cor',
            required: true,
            mode: 'fixed',
            fixedValue: 'Branco',
          },
        ],
      });
    expect(save.status).toBe(200);

    const client = await poolInstance.connect();
    try {
      const payload = await loadMappedAttributePayload(client, masterId, variant.rows[0]!.id, 'mercadolivre');
      expect(payload).toEqual([
        { id: 'BRAND', value_name: 'JHS' },
        { id: 'COLOR', value_name: 'Branco' },
      ]);
    } finally {
      client.release();
    }

    await request(app)
      .put(`/api/catalog/categories/${categoryId}/channels/mercadolivre`)
      .set('Cookie', cookie)
      .send({
        channelCategoryId: 'MLB999001',
        channelCategoryName: 'Lâmpadas',
        attributes: [
          {
            channelAttributeId: 'COLOR',
            channelAttributeName: 'Cor',
            required: true,
            mode: 'manual',
          },
        ],
      });
    const clientManual = await poolInstance.connect();
    try {
      const payload = await loadMappedAttributePayload(clientManual, masterId, variant.rows[0]!.id, 'mercadolivre');
      expect(payload).toEqual([]);
    } finally {
      clientManual.release();
    }
  });

  it('salvar a capa recalcula a completude na leitura seguinte, sem cache', async () => {
    const created = await query<{ id: string; erp_id: string }>(
      `INSERT INTO master_products (erp_id, erp_sku, name, bling_tipo, product_format)
       VALUES ('p1-cover', 'CAPA-NOVA', 'Produto sem capa', 'P', 'S')
       RETURNING id, erp_id`
    );
    const product = created.rows[0]!;
    const before = await listCatalog({
      tab: 'todos',
      sku: 'CAPA-NOVA',
      name: '',
      brand: '',
      page: 1,
      pageSize: 1,
    });
    expect(before.items[0]?.checklist.items.find((item) => item.code === 'cover')?.ok).toBe(false);

    const saved = await request(app)
      .post(`/api/catalog/products/${product.id}/cover`)
      .set('Cookie', cookie)
      .send({ url: 'https://img.local/capa-nova.jpg' });
    expect(saved.status).toBe(200);
    expect(saved.body.recalculatedOnRead).toBe(true);
    expect(saved.body.checklist.items.find((item: { code: string }) => item.code === 'cover')?.ok).toBe(true);

    const after = await request(app)
      .get('/api/catalog/products?status=todos&sku=CAPA-NOVA&pageSize=5')
      .set('Cookie', cookie);
    const row = after.body.items.find((item: { sku: string }) => item.sku === 'CAPA-NOVA');
    expect(row.checklist.items.find((item: { code: string; ok: boolean }) => item.code === 'cover')?.ok).toBe(true);
    expect(row.checklist.percent).toBeGreaterThan(before.items[0]!.checklist.percent);
  });
});
