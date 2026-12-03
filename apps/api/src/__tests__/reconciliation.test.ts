import crypto from 'node:crypto';
import request from 'supertest';
import { newDb, DataType } from 'pg-mem';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { createUser } from '../auth/service.js';
import { DbPoolLike, query, setPool } from '../db/pool.js';
import { runAllMigrationsUp } from '../db/migrator.js';
import { setRedis } from '../lib/redis.js';
import { MarketplaceListing, ErpConnector } from '../connectors/strategy/types.js';
import { refreshMissingCommerce } from '../catalog/full-sync.js';
import { resolveMatchingDecision } from '../engines/pire.js';
import { connectedActiveChannels, reconcileListings, reconcileAll } from '../services/reconciliation.service.js';

describe('reconciliação do anúncio', () => {
  const app = createApp();
  let poolInstance: DbPoolLike;
  let cookie = '';
  let productId = '';
  let erpId = '';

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
      implementation: (value: string) => (value ? value.trim() : ''),
    });
    mem.public.registerFunction({
      name: 'length',
      args: [DataType.text],
      returns: DataType.integer,
      implementation: (value: string) => (value ? value.length : 0),
    });
    const pgAdapter = mem.adapters.createPg();
    poolInstance = new pgAdapter.Pool() as unknown as DbPoolLike;
    setPool(poolInstance);
    setRedis({ ping: async () => 'PONG', quit: async () => 'OK' });
    await runAllMigrationsUp({ stripPartitionClauseForMemDb: true });
    await createUser({
      email: 'op.recon@blingsync.local',
      name: 'Operador Reconciliação',
      password: 'SenhaPessoal!2026',
      roles: ['operator'],
      mustChangePassword: false,
    });
    const login = await request(app).post('/auth/login').send({
      email: 'op.recon@blingsync.local',
      password: 'SenhaPessoal!2026',
    });
    cookie = (Array.isArray(login.headers['set-cookie']) ? login.headers['set-cookie'][0] : login.headers['set-cookie']) ?? '';
    const created = await query<{ id: string; erp_id: string }>(
      `INSERT INTO master_products (erp_id, erp_sku, name, bling_tipo, product_format, ncm_status)
       VALUES ('erp-recon', 'SKU-RECON', 'Lâmpada do ERP', 'P', 'S', 'valid')
       RETURNING id, erp_id`
    );
    productId = created.rows[0]!.id;
    erpId = created.rows[0]!.erp_id;
    const variant = await query<{ id: string }>(
      `INSERT INTO product_variants (master_product_id, erp_sku, is_default, price, stock)
       VALUES ($1, 'SKU-RECON', true, 20, 10)
       RETURNING id`,
      [productId]
    );
    await query(
      `INSERT INTO stock_warehouses (bling_warehouse_id, name, role, include_in_push)
       VALUES ('DEP-RECON', 'Loja', 'seller', true)`
    );
    await query(
      `INSERT INTO variant_stock_balances (variant_id, bling_warehouse_id, saldo_fisico, saldo_virtual)
       VALUES ($1, 'DEP-RECON', 10, 10)`,
      [variant.rows[0]!.id]
    );
  });

  afterAll(async () => {
    if (poolInstance) await poolInstance.end();
    setPool(null);
  });

  it('não sobrepõe reconciliação manual e completa', async () => {
    let release!: () => void;
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const first = reconcileListings(async () => { entered(); await gate; return null; }, { sku: 'SKU-RECON' });
    await started;
    let duplicateReads = 0;
    try {
      await reconcileAll(async () => { duplicateReads += 1; return null; });
      expect(duplicateReads).toBe(0);
    } finally { release(); await first; }
  });

  it('lista divergência e importa imagem sem alterar preço nem estoque do ERP', async () => {
    const listing: MarketplaceListing = {
      externalId: 'MLB123',
      title: 'Anúncio mais barato',
      price: 10,
      stock: 8,
      images: ['https://img.local/canal.jpg'],
      status: 'Ativo',
    };
    const result = await reconcileListings(async (channel) => (channel === 'mercadolivre' ? listing : null));
    expect(result.snapshots).toBe(1);
    expect(result.linked).toBe(0);
    const suggested = await query<{ link_status: string }>(
      `SELECT link_status FROM channel_listing_links WHERE product_id = $1 AND channel = 'mercadolivre'`,
      [productId]
    );
    expect(suggested.rows[0]?.link_status).toBe('sugerido');

    const price = await query<{ price: string; stock: string }>(
      `SELECT price::text AS price, stock::text AS stock FROM product_variants WHERE master_product_id = $1`,
      [productId]
    );
    expect(price.rows[0]).toEqual({ price: '20', stock: '10' });

    const alerts = await request(app).get('/api/divergences').set('Cookie', cookie);
    expect(alerts.status).toBe(200);
    expect(alerts.body.items.map((item: { message: string }) => item.message)).toEqual(expect.arrayContaining([
      'Mercado Livre está R$ 10 mais barato que o Bling',
      'Estoque: Bling 10 x ML 8. Vendeu 2 no ML, estoque no Bling não baixou.',
      'O ML tem 1 imagem, o HUB tem 0',
    ]));
    expect(alerts.body.items[0].erpId).toBe(erpId);

    const imported = await request(app)
      .post(`/api/catalog/products/${productId}/images/import-channel`)
      .set('Cookie', cookie)
      .send({ marketplace: 'mercadolivre', url: 'https://img.local/canal.jpg' });
    expect(imported.status).toBe(201);
    const images = await query<{ url_normalized: string }>(
      `SELECT url_normalized FROM product_images WHERE master_product_id = $1`,
      [productId]
    );
    expect(images.rows[0]?.url_normalized).toBe('https://img.local/canal.jpg');
  });

  it('recupera saldos ausentes de vários produtos em uma consulta sem reler detalhes', async () => {
    const { refreshMissingCommerceBatch } = await import('../catalog/full-sync.js');
    for (const id of ['batch-a', 'batch-b']) {
      const created = await query<{ id: string }>(`INSERT INTO master_products (erp_id, erp_sku, bling_tipo, product_format)
        VALUES ($1, $1, 'P', 'S') RETURNING id`, [id]);
      await query(`INSERT INTO product_variants (master_product_id, erp_sku, is_default, price, stock)
        VALUES ($1, $2, true, 10, NULL)`, [created.rows[0].id, id]);
    }
    let calls = 0;
    const erp = { pullStockBalances: async (ids: string[]) => {
      calls += 1;
      return ids.map((externalId) => ({ externalId, raw: { produto: { id: externalId }, saldoVirtualTotal: 7,
        depositos: [{ id: 'DEP-RECON', saldoFisico: 7, saldoVirtual: 7 }] } }));
    }, readCommerce: async () => { throw new Error('unexpected detail read'); } } as unknown as ErpConnector;
    const values = await refreshMissingCommerceBatch(erp, ['batch-a', 'batch-b']);
    expect(calls).toBe(1);
    expect(values.get('batch-a')).toEqual({ price: 10, stock: 7 });
    expect(values.get('batch-b')).toEqual({ price: 10, stock: 7 });
  });

  it('recupera preço do snapshot e só consulta saldos quando necessários', async () => {
    const { BlingErpConnector } = await import('../connectors/bling/bling-erp.js');
    await query(`INSERT INTO master_products (erp_id, erp_sku, bling_tipo, product_format, last_bling_snapshot, erp_snapshot_complete, erp_snapshot_at)
      VALUES ('erp-price-cache', 'PRICE-CACHE', 'P', 'S', $1, true, now())`,
      [JSON.stringify({ id: 'erp-price-cache', codigo: 'PRICE-CACHE', preco: 25, formato: 'S' })]);
    let stockReads = 0;
    let productReads = 0;
    const erp = new BlingErpConnector({
      list: async () => { throw new Error('unexpected list'); }, children: async () => [],
      pull: async () => { productReads += 1; throw new Error('unexpected product read'); },
      stock: async () => { stockReads += 1; return []; },
      create: async () => { throw new Error('unexpected write'); },
    });
    expect((await erp.readCommerce('erp-price-cache', { price: true, stock: false }))?.lines[0]?.price).toBe(25);
    expect(productReads).toBe(0);
    expect(stockReads).toBe(0);
    await erp.readCommerce('erp-price-cache', { price: false, stock: true });
    expect(productReads).toBe(0);
    expect(stockReads).toBe(1);
  });

  it('persiste preço zero retornado pelo ERP como dado carregado', async () => {
    const created = await query<{ id: string }>(`INSERT INTO master_products (erp_id, erp_sku, bling_tipo, product_format)
      VALUES ('erp-zero', 'ZERO', 'P', 'S') RETURNING id`);
    await query(`INSERT INTO product_variants (master_product_id, erp_sku, is_default, price, stock)
      VALUES ($1, 'ZERO', true, NULL, 0)`, [created.rows[0].id]);
    const erp = { readCommerce: async () => ({ externalId: 'erp-zero', sku: 'ZERO', changedAt: null,
      lines: [{ externalId: 'erp-zero', sku: 'ZERO', price: 0 }], balances: [] }) } as unknown as ErpConnector;
    expect((await refreshMissingCommerce(erp, 'erp-zero')).price).toBe(0);
  });

  it('não repete fallback comercial para dados ausentes e aceita preço zero carregado', async () => {
    const created = await query<{ id: string }>(`INSERT INTO master_products (erp_id, erp_sku, bling_tipo, product_format)
      VALUES ('erp-negative-commerce', 'NEG-COMMERCE', 'P', 'S') RETURNING id`);
    await query(`INSERT INTO product_variants (master_product_id, erp_sku, is_default, price, stock)
      VALUES ($1, 'NEG-COMMERCE', true, NULL, NULL)`, [created.rows[0].id]);
    let calls = 0;
    const erp = { readCommerce: async () => { calls += 1; return null; } } as unknown as ErpConnector;
    await refreshMissingCommerce(erp, 'erp-negative-commerce');
    await refreshMissingCommerce(erp, 'erp-negative-commerce');
    expect(calls).toBe(1);
    await query(`UPDATE product_variants SET price = 0, stock = 0 WHERE master_product_id = $1`, [created.rows[0].id]);
    expect(await refreshMissingCommerce(erp, 'erp-negative-commerce')).toEqual({ price: 0, stock: 0 });
    expect(calls).toBe(1);
  });

  it('grava o preço do ERP na variação ATL-368 e vincula o anúncio da Nuvemshop', async () => {
    const created = await query<{ id: string }>(
      `INSERT INTO master_products (erp_id, erp_sku, name, bling_tipo, product_format, ncm_status)
       VALUES ('erp-atl', 'ATL-368', 'Produto ATL', 'P', 'S', 'valid')
       RETURNING id`
    );
    const atlId = created.rows[0]!.id;
    await query(
      `INSERT INTO product_variants (master_product_id, erp_sku, is_default, price, stock)
       VALUES ($1, 'ATL-368', true, NULL, NULL)`,
      [atlId]
    );
    const erp = {
      readCommerce: async () => ({
        externalId: 'erp-atl',
        sku: 'ATL-368',
        changedAt: null,
        lines: [{ externalId: 'erp-atl', sku: 'ATL-368', price: 180 }],
        balances: [{
          externalId: 'erp-atl',
          raw: {
            produto: { id: 'erp-atl' },
            saldoVirtualTotal: 4,
            depositos: [{ id: '1', saldoVirtual: 4, saldoFisico: 4 }],
          },
        }],
      }),
    } as unknown as ErpConnector;
    const refreshed = await refreshMissingCommerce(erp, 'erp-atl');
    expect(refreshed.price).toBe(180);

    const listing: MarketplaceListing = {
      externalId: '1578151393',
      title: 'Anúncio ATL-368',
      price: 180,
      stock: 4,
      images: [],
      status: 'Ativo',
    };
    const result = await reconcileListings(async (channel, product) => (
      channel === 'nuvemshop' && product.sku === 'ATL-368' ? listing : null
    ), { sku: 'ATL-368' });
    expect(result.linked).toBe(0);
    const link = await query<{ listing_id: string; link_status: string }>(
      `SELECT listing_id, link_status FROM channel_listing_links WHERE product_id = $1 AND channel = 'nuvemshop'`,
      [atlId]
    );
    expect(link.rows[0]).toEqual({ listing_id: '1578151393', link_status: 'sugerido' });
    const price = await query<{ price: string }>(
      `SELECT price::text AS price FROM product_variants WHERE master_product_id = $1 AND erp_sku = 'ATL-368'`,
      [atlId]
    );
    expect(Number(price.rows[0]?.price)).toBe(180);
  });

  it('não derruba a rodada quando o anúncio já está vinculado a outro produto', async () => {
    const other = await query<{ id: string }>(
      `INSERT INTO master_products (erp_id, erp_sku, name, bling_tipo, product_format)
       VALUES ('erp-dup', 'SKU-DUP', 'Duplicado', 'P', 'S')
       RETURNING id`
    );
    await query(
      `INSERT INTO product_variants (master_product_id, erp_sku, is_default, price, stock)
       VALUES ($1, 'SKU-DUP', true, 9, 1)`,
      [other.rows[0]!.id]
    );
    await query(
      `INSERT INTO channel_listing_links (product_id, channel, listing_id, link_status)
       VALUES ($1, 'nuvemshop', 'NS-JA-VINCULADO', 'vinculado')`,
      [productId]
    );
    const listing: MarketplaceListing = {
      externalId: 'NS-JA-VINCULADO',
      title: 'Já vinculado',
      price: 20,
      stock: 10,
      images: [],
      status: 'Ativo',
    };
    const result = await reconcileListings(async (channel) => (channel === 'nuvemshop' ? listing : null), { sku: 'SKU-DUP' });
    expect(result.scanned).toBe(1);
    expect(result.linked).toBe(0);
    const owners = await query<{ count: number }>(
      `SELECT count(*)::int AS count FROM channel_listing_links WHERE channel = 'nuvemshop' AND listing_id = 'NS-JA-VINCULADO'`
    );
    expect(owners.rows[0]?.count).toBe(1);
  });

  it('mostra Nuvemshop como Conectado em activeChannels mesmo quando há 0 vínculos iniciais', async () => {
    await query(`DELETE FROM channel_listing_links WHERE channel = 'nuvemshop'`);
    await query(
      `INSERT INTO oauth_tokens (provider, access_token_enc, refresh_token_enc, expires_at)
       VALUES ('nuvemshop', 'enc_tok', NULL, $1)
       ON CONFLICT (provider) DO UPDATE SET expires_at = EXCLUDED.expires_at`,
      [new Date(Date.now() + 86_400_000).toISOString()]
    );
    const home = await request(app).get('/api/catalog/home').set('Cookie', cookie);
    expect(home.status).toBe(200);
    const ns = (home.body.activeChannels as Array<{ id: string; connected: boolean; statusLabel: string; linkedCount: number }>)
      .find((ch) => ch.id === 'nuvemshop');
    expect(ns).toMatchObject({
      id: 'nuvemshop',
      connected: true,
      statusLabel: 'Conectado',
      linkedCount: 0,
    });
    const channels = await connectedActiveChannels();
    expect(channels).toEqual(['nuvemshop']);
  });

  it('atualiza o snapshot do canal sem abrir uma segunda linha', async () => {
    const listing: MarketplaceListing = {
      externalId: 'MLB999',
      title: 'Anúncio atualizado',
      price: 18,
      stock: 7,
      images: ['https://img.local/novo.jpg'],
      status: 'Ativo',
    };
    await reconcileListings(async (channel) => (channel === 'mercadolivre' ? listing : null), { sku: 'SKU-RECON' });
    await reconcileListings(async (channel) => (channel === 'mercadolivre' ? listing : null), { sku: 'SKU-RECON' });
    const rows = await query<{ external_id: string }>(
      `SELECT external_id FROM marketplace_listings_snapshot WHERE product_id = $1 AND marketplace = 'mercadolivre'`,
      [productId]
    );
    expect(rows.rows).toEqual([{ external_id: 'MLB999' }]);
  });

  it('mantém o snapshot quando a leitura do canal falha', async () => {
    await query(
      `INSERT INTO marketplace_listings_snapshot (product_id, marketplace, external_id, payload_json)
       VALUES ($1, 'nuvemshop', 'NS-ANTIGO', '{"price":20}')
       ON CONFLICT (product_id, marketplace) DO UPDATE
       SET external_id = EXCLUDED.external_id, payload_json = EXCLUDED.payload_json`,
      [productId]
    );
    const result = await reconcileListings(async (channel) => {
      if (channel === 'nuvemshop') throw new Error('Nuvemshop respondeu 503');
      return null;
    }, { sku: 'SKU-RECON' });
    expect(result.scanned).toBe(1);
    const kept = await query<{ external_id: string }>(
      `SELECT external_id FROM marketplace_listings_snapshot WHERE product_id = $1 AND marketplace = 'nuvemshop'`,
      [productId]
    );
    expect(kept.rows).toEqual([{ external_id: 'NS-ANTIGO' }]);
  });

  it('confirma o vínculo com dois sinais e manda um sinal só para Vínculos', async () => {
    const created = await query<{ id: string }>(
      `INSERT INTO master_products (erp_id, erp_sku, name, bling_tipo, product_format)
       VALUES ('erp-sinais', 'SKU-SINAL', 'Lâmpada LED', 'P', 'S')
       RETURNING id`
    );
    const id = created.rows[0]!.id;
    await query(
      `INSERT INTO product_variants (master_product_id, erp_sku, ean, is_default, price, stock)
       VALUES ($1, 'SKU-SINAL', '7891000000001', true, 30, 2)`,
      [id]
    );
    const skuOnly: MarketplaceListing = {
      externalId: 'NS-UM-SINAL',
      title: 'Nome diferente do ERP',
      price: 30,
      stock: 2,
      images: [],
      status: 'Ativo',
      signals: ['sku'],
    };
    const suggested = await reconcileListings(async (channel) => (channel === 'nuvemshop' ? skuOnly : null), { sku: 'SKU-SINAL' });
    expect(suggested.linked).toBe(0);
    const one = await query<{ link_status: string }>(
      `SELECT link_status FROM channel_listing_links WHERE product_id = $1 AND channel = 'nuvemshop'`,
      [id]
    );
    expect(one.rows[0]?.link_status).toBe('sugerido');
    const queue = await request(app).get('/api/matching/queue').set('Cookie', cookie);
    expect(queue.status).toBe(200);
    expect(queue.body.items).toEqual(expect.arrayContaining([
      expect.objectContaining({
        platform: 'nuvemshop',
        platformProductId: 'NS-UM-SINAL',
        candidate: expect.objectContaining({ erpSku: 'SKU-SINAL' }),
      }),
    ]));
    const operator = await query<{ id: string }>(`SELECT id FROM users WHERE email = 'op.recon@blingsync.local'`);
    await resolveMatchingDecision({
      platform: 'nuvemshop',
      platformProductId: 'NS-UM-SINAL',
      userId: operator.rows[0]!.id,
      action: 'confirm',
      masterProductId: id,
    });
    const confirmedSuggestion = await query<{ link_status: string }>(
      `SELECT link_status FROM channel_listing_links WHERE product_id = $1 AND listing_id = 'NS-UM-SINAL'`,
      [id]
    );
    expect(confirmedSuggestion.rows[0]?.link_status).toBe('vinculado');

    await query(`DELETE FROM channel_listing_links WHERE product_id = $1 AND channel = 'nuvemshop'`, [id]);
    const both: MarketplaceListing = {
      externalId: 'NS-DOIS-SINAIS',
      title: 'Lâmpada LED',
      price: 30,
      stock: 2,
      images: [],
      status: 'Ativo',
      signals: ['sku', 'ean'],
    };
    const confirmed = await reconcileListings(async (channel) => (channel === 'nuvemshop' ? both : null), { sku: 'SKU-SINAL' });
    expect(confirmed.linked).toBe(1);
    const two = await query<{ link_status: string }>(
      `SELECT link_status FROM channel_listing_links WHERE product_id = $1 AND listing_id = 'NS-DOIS-SINAIS'`,
      [id]
    );
    expect(two.rows[0]?.link_status).toBe('vinculado');
  });
});
