import crypto from 'node:crypto';
import { newDb, DataType } from 'pg-mem';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { OAuthTokenManager } from '../connectors/oauth-token-manager.js';
import { resetNuvemshopRateLimitForTests, setNuvemshopFetchForTests } from '../connectors/nuvemshop/nuvemshop-http.js';
import { pushSeoToNuvemshop } from '../connectors/nuvemshop/nuvemshop-seo.js';
import { DbPoolLike, query, setPool } from '../db/pool.js';
import { runAllMigrationsUp } from '../db/migrator.js';
import { setRedis } from '../lib/redis.js';
import { enqueueSeoPushBatch, getSeoPushStatus } from '../queues/seo-nuvemshop-worker.js';

/**
 * SEO em anúncio já publicado: só preenche o que está vazio na Nuvemshop,
 * nunca altera handle e não gasta PUT quando tudo já está preenchido.
 */
describe('pushSeoToNuvemshop — anúncio existente', () => {
  let pool: DbPoolLike;
  const previousStore = process.env.NUVEMSHOP_STORE_ID;
  let remote: Record<string, unknown>;
  const calls: Array<{ method: string; url: string; body?: Record<string, unknown> }> = [];

  const SEO = {
    title: 'Protetor Contra Surtos DPS 150V',
    description: 'Protetor contra surtos DPS 150V para quadros elétricos. Proteja sua instalação — compre já com entrega rápida!',
    tags: 'dps, protetor de surto',
    handle: 'protetor-surtos-dps-150v',
  };

  beforeAll(async () => {
    const mem = newDb();
    mem.public.registerFunction({ name: 'gen_random_uuid', returns: DataType.uuid, impure: true, implementation: () => crypto.randomUUID() });
    mem.public.registerFunction({ name: 'trim', args: [DataType.text], returns: DataType.text, implementation: (v: string) => v?.trim() ?? '' });
    mem.public.registerFunction({ name: 'length', args: [DataType.text], returns: DataType.integer, implementation: (v: string) => v?.length ?? 0 });
    const adapter = mem.adapters.createPg();
    pool = new adapter.Pool() as unknown as DbPoolLike;
    setPool(pool);
    setRedis({ ping: async () => 'PONG', quit: async () => 'OK' });
    await runAllMigrationsUp({ stripPartitionClauseForMemDb: true });
    process.env.NUVEMSHOP_STORE_ID = '998877';
    await new OAuthTokenManager().upsertToken({
      provider: 'nuvemshop',
      accessToken: 'token-de-teste',
      refreshToken: null,
      expiresAt: new Date(Date.now() + 60 * 60 * 1000),
    });
    setNuvemshopFetchForTests(async (url, init) => {
      const method = init?.method ?? 'GET';
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
      calls.push({ method, url, body });
      if (method === 'PUT') remote = { ...remote, ...body };
      return new Response(JSON.stringify(method === 'GET' ? remote : remote), {
        status: 200,
        headers: { 'content-type': 'application/json', 'x-rate-limit-remaining': '20' },
      });
    });
  });

  beforeEach(() => {
    calls.length = 0;
    resetNuvemshopRateLimitForTests();
  });

  afterAll(async () => {
    setNuvemshopFetchForTests(null);
    if (previousStore === undefined) delete process.env.NUVEMSHOP_STORE_ID;
    else process.env.NUVEMSHOP_STORE_ID = previousStore;
    if (pool) await pool.end();
    setPool(null);
  });

  it('seo_title vazio e seo_description preenchida → o PUT leva só os vazios, nunca handle', async () => {
    remote = { id: 555, seo_title: { pt: '' }, seo_description: { pt: 'Texto do operador' }, tags: '', handle: { pt: 'url-antiga' } };
    const result = await pushSeoToNuvemshop('555', SEO);
    expect(result).toEqual({ status: 'sent', sent: ['seo_title', 'tags'], kept: ['seo_description'] });
    const put = calls.find((call) => call.method === 'PUT');
    expect(put?.url).toContain('/998877/products/555');
    expect(put?.body).toEqual({ seo_title: { pt: SEO.title }, tags: SEO.tags });
    expect(put?.body).not.toHaveProperty('handle');
    expect(put?.body).not.toHaveProperty('seo_description');
    expect(remote.seo_description).toEqual({ pt: 'Texto do operador' });
    expect(remote.handle).toEqual({ pt: 'url-antiga' });
  });

  it('idempotente: na segunda vez tudo está preenchido → skipped, sem PUT', async () => {
    const result = await pushSeoToNuvemshop('555', SEO);
    expect(result.status).toBe('skipped');
    expect(calls.filter((call) => call.method === 'PUT')).toHaveLength(0);
    expect(calls.filter((call) => call.method === 'GET')).toHaveLength(1);
  });

  it('lote de SEO: só produtos com SEO aprovado e vínculo na Nuvemshop; progresso sent/skipped', async () => {
    const product = await query<{ id: string }>(
      `INSERT INTO master_products (erp_id, erp_sku, name, bling_tipo, product_format, meta_description, keywords, seo_slug)
       VALUES ('7001', 'SEO-1', 'Protetor Contra Surtos DPS 150V', 'P', 'S', $1, '{dps,protetor de surto}', 'protetor-surtos-dps-150v')
       RETURNING id::text AS id`,
      [SEO.description]
    );
    const productId = product.rows[0].id;
    await query(
      `INSERT INTO ai_enrichment_suggestions (product_id, suggested_meta_description, suggested_slug, status)
       VALUES ($1, $2, 'protetor-surtos-dps-150v', 'approved')`,
      [productId, SEO.description]
    );
    await query(
      `INSERT INTO channel_listing_links (product_id, channel, listing_id, link_status) VALUES ($1, 'nuvemshop', '777', 'vinculado')`,
      [productId]
    );
    remote = { id: 777, seo_title: { pt: '' }, seo_description: null, tags: 'tag do operador', handle: { pt: 'url-publicada' } };

    const batch = await enqueueSeoPushBatch({ productIds: [productId] }, null);
    expect(batch.queued).toBe(1);
    const status = await getSeoPushStatus(batch.batchId);
    expect(status).toMatchObject({ running: false, total: 1, processed: 1, sent: 1, skipped: 0, failed: 0 });
    expect(status!.items[0].detail).toContain('enviados: seo_title, seo_description');
    expect(status!.items[0].detail).toContain('mantidos (já preenchidos): tags');
    expect(remote.tags).toBe('tag do operador');
    expect(remote.handle).toEqual({ pt: 'url-publicada' });

    // Segunda rodada: nada vazio → skipped, sem PUT.
    calls.length = 0;
    const again = await enqueueSeoPushBatch({ productIds: [productId] }, null);
    const againStatus = await getSeoPushStatus(again.batchId);
    expect(againStatus).toMatchObject({ sent: 0, skipped: 1, failed: 0 });
    expect(calls.filter((call) => call.method === 'PUT')).toHaveLength(0);
  });
});
