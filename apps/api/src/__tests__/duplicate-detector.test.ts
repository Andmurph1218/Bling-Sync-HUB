import crypto from 'node:crypto';
import request from 'supertest';
import { newDb, DataType } from 'pg-mem';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { createUser } from '../auth/service.js';
import { DbPoolLike, query, setPool } from '../db/pool.js';
import { runAllMigrationsUp } from '../db/migrator.js';
import { setRedis } from '../lib/redis.js';
import { RemoteListing } from '../connectors/strategy/types.js';
import { detectDuplicates } from '../services/duplicate-detector.service.js';

describe('detector de duplicidade', () => {
  const app = createApp();
  let poolInstance: DbPoolLike;
  let cookie = '';
  let keeperId = '';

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
      email: 'op.dup@blingsync.local',
      name: 'Operador Duplicidade',
      password: 'SenhaPessoal!2026',
      roles: ['operator'],
      mustChangePassword: false,
    });
    const login = await request(app).post('/auth/login').send({
      email: 'op.dup@blingsync.local',
      password: 'SenhaPessoal!2026',
    });
    cookie = (Array.isArray(login.headers['set-cookie']) ? login.headers['set-cookie'][0] : login.headers['set-cookie']) ?? '';

    const first = await query<{ id: string }>(
      `INSERT INTO master_products (erp_id, erp_sku, name, bling_tipo, product_format, ncm_status, ncm_fiscal_risk)
       VALUES ('erp-a', 'SKU-A', 'Lâmpada A', 'P', 'S', 'valid', false) RETURNING id`
    );
    const second = await query<{ id: string }>(
      `INSERT INTO master_products (erp_id, erp_sku, name, bling_tipo, product_format, ncm_status, ncm_fiscal_risk)
       VALUES ('erp-b', 'SKU-B', 'Lâmpada B', 'P', 'S', 'valid', false) RETURNING id`
    );
    keeperId = first.rows[0]!.id;
    const ready = await query<{ id: string }>(
      `INSERT INTO master_products (erp_id, erp_sku, name, bling_tipo, product_format, ncm_status, ncm_fiscal_risk)
       VALUES ('erp-c', 'SKU-ML', 'Lâmpada pronta', 'P', 'S', 'valid', false) RETURNING id`
    );
    await query(
      `INSERT INTO product_variants (master_product_id, erp_sku, is_default, price, stock, ean, ean_status)
       VALUES ($1, 'SKU-A', true, 10, 1, '7891000000001', 'valid'), ($2, 'SKU-B', true, 10, 1, '7891000000001', 'duplicate')`,
      [first.rows[0]!.id, second.rows[0]!.id]
    );
    await query(
      `INSERT INTO product_variants (master_product_id, erp_sku, is_default, price, stock, ean_status)
       VALUES ($1, 'SKU-ML', true, 10, 1, 'valid')`,
      [ready.rows[0]!.id]
    );
    await query(
      `INSERT INTO product_images (master_product_id, source_url, url_normalized, source_platform, is_cover_eligible)
       VALUES ($1, 'https://img.local/ml.jpg', 'https://img.local/ml.jpg', 'bling', true)`,
      [ready.rows[0]!.id]
    );
  });

  afterAll(async () => {
    if (poolInstance) await poolInstance.end();
    setPool(null);
  });

  it('grava SKU repetido e anúncio ativo, e o operador arquiva o duplicado do ERP', async () => {
    const listings = new Map<string, RemoteListing[]>([
      ['SKU-ML', [{ id: 'MLB123', title: 'Já publicado', price: 10, status: 'Ativo' }]],
    ]);
    const found = await detectDuplicates(async (channel, input) => (
      channel === 'mercadolivre' ? listings.get(input.sku) ?? [] : []
    ));
    expect(found.erp).toBe(2);
    expect(found.marketplace).toBe(1);

    const list = await request(app).get('/api/duplicates').set('Cookie', cookie);
    expect(list.status).toBe(200);
    expect(list.body.total).toBe(3);
    const marketplace = list.body.items.find((item: { conflictType: string }) => item.conflictType === 'marketplace');
    expect(marketplace.label).toBe('Já existe no Mercado Livre - MLB123');
    const erpAlert = list.body.items.find(
      (item: { conflictType: string; productId: string }) => item.conflictType === 'erp_ean' && item.productId !== keeperId
    );

    const archived = await request(app)
      .post(`/api/duplicates/${erpAlert.id}/resolve`)
      .set('Cookie', cookie)
      .send({ action: 'archive' });
    expect(archived.status).toBe(200);
    const product = await query<{ archived_at: string | null }>(
      `SELECT archived_at FROM master_products WHERE id = $1`,
      [erpAlert.productId]
    );
    expect(product.rows[0]?.archived_at).toBeTruthy();

    const linked = await request(app)
      .post(`/api/duplicates/${marketplace.id}/resolve`)
      .set('Cookie', cookie)
      .send({ action: 'link' });
    expect(linked.status).toBe(200);
    const link = await query<{ listing_id: string }>(
      `SELECT listing_id FROM channel_listing_links WHERE product_id = $1 AND channel = 'mercadolivre'`,
      [marketplace.productId]
    );
    expect(link.rows[0]?.listing_id).toBe('MLB123');

    const again = await detectDuplicates(async () => []);
    expect(again.marketplace).toBe(0);
    const open = await request(app).get('/api/duplicates').set('Cookie', cookie);
    expect(open.body.items.some((item: { id: string }) => item.id === erpAlert.id || item.id === marketplace.id)).toBe(false);
  });

  describe('memória de veredito (DEDUP_VERDICT_TTL_DAYS = 30)', () => {
    const noListings = async () => [];
    const DAY = 24 * 60 * 60 * 1000;

    /** Par de produtos com o mesmo EAN: o detector cria 1 alerta erp_ean em cada lado. */
    async function eanPair(tag: string, ean: string): Promise<[string, string]> {
      const ids: string[] = [];
      for (const side of ['1', '2']) {
        const created = await query<{ id: string }>(
          `INSERT INTO master_products (erp_id, erp_sku, name, bling_tipo, product_format, ncm_status, ncm_fiscal_risk)
           VALUES ($1, $2, 'Par de teste', 'P', 'S', 'valid', false) RETURNING id::text AS id`,
          [`v-${tag}-${side}`, `SKU-${tag}-${side}`]
        );
        await query(
          `INSERT INTO product_variants (master_product_id, erp_sku, is_default, price, stock, ean, ean_status)
           VALUES ($1, $2, true, 10, 1, $3, 'valid')`,
          [created.rows[0]!.id, `SKU-${tag}-${side}`, ean]
        );
        ids.push(created.rows[0]!.id);
      }
      return [ids[0]!, ids[1]!];
    }

    /** Fecha o par como o operador faria após o veredito da IA, com data configurável. */
    async function closeWithVerdict(tag: string, verdict: 'different' | 'same_product', daysAgo: number): Promise<void> {
      await query(
        `UPDATE duplicate_alerts SET status = 'resolved', ai_verdict = $1, ai_justification = 'veredito do teste', resolved_at = $2
         WHERE status = 'open' AND conflict_type = 'erp_ean'
           AND product_id IN (SELECT id FROM master_products WHERE erp_id IN ($3, $4))`,
        [verdict, new Date(Date.now() - daysAgo * DAY).toISOString(), `v-${tag}-1`, `v-${tag}-2`]
      );
    }

    async function count(tag: string, status: string): Promise<number> {
      const rows = await query<{ c: number }>(
        `SELECT count(*)::int AS c FROM master_products mp JOIN duplicate_alerts a ON a.product_id = mp.id
         WHERE mp.erp_id IN ($1, $2) AND a.conflict_type = 'erp_ean' AND a.status = $3`,
        [`v-${tag}-1`, `v-${tag}-2`, status]
      );
      return rows.rows[0]?.c ?? 0;
    }

    it('2 scans seguidos: o segundo não reabre o par fechado com veredito', async () => {
      await eanPair('vd', '7899990000011');
      await detectDuplicates(noListings);
      expect(await count('vd', 'open')).toBe(2);
      await closeWithVerdict('vd', 'different', 0);

      const second = await detectDuplicates(noListings);
      expect(await count('vd', 'open')).toBe(0);
      expect(second.suppressed).toBeGreaterThanOrEqual(2);
    });

    it('par com alerta aberto continua aberto (pendência real, sem duplicar)', async () => {
      await eanPair('op', '7899990000028');
      await detectDuplicates(noListings);
      await detectDuplicates(noListings);
      expect(await count('op', 'open')).toBe(2);
    });

    it('veredito fechado há mais de 30 dias: TTL expirou e o par volta a abrir', async () => {
      await eanPair('old', '7899990000035');
      await detectDuplicates(noListings);
      await closeWithVerdict('old', 'same_product', 31);
      await detectDuplicates(noListings);
      expect(await count('old', 'open')).toBe(2);
    });

    it('reabertura antiga (aberta sem veredito depois do fechamento) volta ao veredito', async () => {
      await eanPair('re', '7899990000042');
      await detectDuplicates(noListings);
      await closeWithVerdict('re', 'different', 2);
      // O detector antigo recriava o par como 'open' sem veredito.
      await query(
        `INSERT INTO duplicate_alerts (product_id, conflict_type, external_id, status)
         SELECT a.product_id, a.conflict_type, a.external_id, 'open'
         FROM master_products mp JOIN duplicate_alerts a ON a.product_id = mp.id
         WHERE mp.erp_id IN ('v-re-1', 'v-re-2') AND a.conflict_type = 'erp_ean'`
      );
      expect(await count('re', 'open')).toBe(2);
      const scan = await detectDuplicates(noListings);
      expect(scan.reopeningsClosed).toBe(2);
      expect(await count('re', 'open')).toBe(0);
      const verdicts = await query<{ ai_verdict: string }>(
        `SELECT a.ai_verdict FROM master_products mp JOIN duplicate_alerts a ON a.product_id = mp.id
         WHERE mp.erp_id IN ('v-re-1', 'v-re-2') AND a.conflict_type = 'erp_ean'`
      );
      expect(verdicts.rows.every((row) => row.ai_verdict === 'different')).toBe(true);
    });

    it('POST /api/admin/duplicates/scan?force=true reabre mesmo dentro do TTL (só admin)', async () => {
      await eanPair('fc', '7899990000059');
      await detectDuplicates(noListings);
      await closeWithVerdict('fc', 'different', 0);

      expect((await request(app).post('/api/admin/duplicates/scan?force=true').set('Cookie', cookie)).status).toBe(403);

      await createUser({
        email: 'admin.dup@blingsync.local',
        name: 'Admin Duplicidade',
        password: 'SenhaPessoal!2026',
        roles: ['admin'],
        mustChangePassword: false,
      });
      const login = await request(app).post('/auth/login').send({ email: 'admin.dup@blingsync.local', password: 'SenhaPessoal!2026' });
      const adminCookie = (Array.isArray(login.headers['set-cookie']) ? login.headers['set-cookie'][0] : login.headers['set-cookie']) ?? '';

      const normal = await request(app).post('/api/admin/duplicates/scan').set('Cookie', adminCookie);
      expect(normal.status).toBe(200);
      expect(normal.body.force).toBe(false);
      expect(await count('fc', 'open')).toBe(0);

      const forced = await request(app).post('/api/admin/duplicates/scan?force=true').set('Cookie', adminCookie);
      expect(forced.status).toBe(200);
      expect(forced.body.force).toBe(true);
      expect(await count('fc', 'open')).toBe(2);
    });
  });
});
