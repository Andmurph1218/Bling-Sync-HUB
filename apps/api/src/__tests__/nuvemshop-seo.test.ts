import crypto from 'node:crypto';
import { newDb, DataType } from 'pg-mem';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { OAuthTokenManager } from '../connectors/oauth-token-manager.js';
import { resetNuvemshopRateLimitForTests, setNuvemshopFetchForTests } from '../connectors/nuvemshop/nuvemshop-http.js';
import { classifySeo, isTemplateSeo, pushSeoToNuvemshop } from '../connectors/nuvemshop/nuvemshop-seo.js';
import { DbPoolLike, query, setPool } from '../db/pool.js';
import { runAllMigrationsUp } from '../db/migrator.js';
import { setRedis } from '../lib/redis.js';
import {
  enqueueSeoPushBatch,
  feedSeoBatch,
  getSeoPushStatus,
  pauseSeoBatch,
  previewSeoPush,
  resumeSeoBatch,
  startSeoRollback,
} from '../queues/seo-nuvemshop-worker.js';

/** SEO real do modelo automático da loja (lido em produção em 14/12/2026). */
const TEMPLATE = {
  seo_title: { pt: '20-25A - Disjuntor Motor 20-25a 3p Jng | JHSHOPPING' },
  seo_description: { pt: 'Compre Disjuntor Motor 20-25a 3p Jng código 20-25A. Componente de automação industrial original com garantia e envio imediato. Confira!' },
  tags: '20-25a, disjuntor, disjuntor-motor',
};

describe('isTemplateSeo — detecção conservadora do modelo automático', () => {
  it('os três campos no padrão → template', () => {
    expect(isTemplateSeo(TEMPLATE)).toBe(true);
    expect(classifySeo(TEMPLATE)).toBe('template');
    // Variação sem espaço antes da barra também é o modelo.
    expect(isTemplateSeo({ ...TEMPLATE, seo_title: { pt: '20-25A - Disjuntor Motor 20-25a 3p Jng| JHSHOPPING' } })).toBe(true);
  });

  it('um único campo fora do padrão → preservado (não é template)', () => {
    expect(isTemplateSeo({ ...TEMPLATE, seo_title: { pt: '20-25A - Disjuntor Motor 20-25a 3p Jng' } })).toBe(false);
    expect(isTemplateSeo({ ...TEMPLATE, seo_title: { pt: 'Disjuntor Motor 20-25A | JHSHOPPING' } })).toBe(false);
    expect(isTemplateSeo({ ...TEMPLATE, seo_description: { pt: 'Disjuntor motor com proteção térmica, código 20-25A.' } })).toBe(false);
    expect(isTemplateSeo({ ...TEMPLATE, seo_description: { pt: 'Compre Disjuntor Motor 20-25a 3p Jng com garantia.' } })).toBe(false);
    expect(isTemplateSeo({ ...TEMPLATE, tags: '20-25a, disjuntor, Disjuntor Motor' })).toBe(false);
    expect(isTemplateSeo({ ...TEMPLATE, tags: 'disjuntor, disjuntor-motor' })).toBe(false);
    expect(classifySeo({ ...TEMPLATE, tags: 'disjuntor, disjuntor-motor' })).toBe('manual');
  });

  it('campo vazio nunca é template: é "vazio" (preenche-se só ele)', () => {
    const empty = { seo_title: { pt: '' }, seo_description: null, tags: '' };
    expect(isTemplateSeo(empty)).toBe(false);
    expect(classifySeo(empty)).toBe('empty');
    expect(classifySeo({ ...TEMPLATE, seo_description: { pt: '' } })).toBe('empty');
  });
});

describe('SEO na Nuvemshop — modo seguro, preview, backup e rollback', () => {
  let pool: DbPoolLike;
  const previousStore = process.env.NUVEMSHOP_STORE_ID;
  const remote = new Map<string, Record<string, unknown>>();
  const calls: Array<{ method: string; listing: string; body?: Record<string, unknown> }> = [];

  const SEO = {
    title: 'Disjuntor Motor 20-25A 3P JNG',
    description: 'Disjuntor motor 20-25A tripolar JNG para proteção de motores elétricos. Compre já com entrega rápida e garantia!',
    tags: 'disjuntor motor, jng, 20-25a',
    handle: 'disjuntor-motor-20-25a-jng',
  };

  async function product(erpId: string, listingId: string, remoteSeo: Record<string, unknown>): Promise<string> {
    const created = await query<{ id: string }>(
      `INSERT INTO master_products (erp_id, erp_sku, name, bling_tipo, product_format, meta_description, keywords, seo_slug)
       VALUES ($1, $2, $3, 'P', 'S', $4, '{disjuntor motor,jng,20-25a}', $5)
       RETURNING id::text AS id`,
      [erpId, `SKU-${erpId}`, SEO.title, SEO.description, SEO.handle]
    );
    const id = created.rows[0].id;
    await query(
      `INSERT INTO ai_enrichment_suggestions (product_id, suggested_meta_description, suggested_slug, status) VALUES ($1, $2, $3, 'approved')`,
      [id, SEO.description, SEO.handle]
    );
    await query(`INSERT INTO channel_listing_links (product_id, channel, listing_id, link_status) VALUES ($1, 'nuvemshop', $2, 'vinculado')`, [id, listingId]);
    remote.set(listingId, { id: Number(listingId), handle: { pt: 'url-publicada' }, ...remoteSeo });
    return id;
  }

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
      provider: 'nuvemshop', accessToken: 'token-de-teste', refreshToken: null, expiresAt: new Date(Date.now() + 3_600_000),
    });
    setNuvemshopFetchForTests(async (url, init) => {
      const method = init?.method ?? 'GET';
      const listing = url.split('/products/')[1]?.split(/[/?]/)[0] ?? '';
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
      calls.push({ method, listing, body });
      if (method === 'PUT') {
        // Como a Nuvemshop real: tags gravadas voltam em ordem alfabética.
        const stored = { ...body };
        if (typeof stored.tags === 'string') {
          stored.tags = stored.tags.split(',').map((tag) => tag.trim()).filter(Boolean).sort().join(', ');
        }
        remote.set(listing, { ...remote.get(listing), ...stored });
      }
      return new Response(JSON.stringify(remote.get(listing) ?? {}), {
        status: remote.has(listing) ? 200 : 404,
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

  it('template → substitui os 3 campos (nunca handle) e entrega o backup antes do PUT', async () => {
    remote.set('500', { id: 500, handle: { pt: 'url-publicada' }, ...TEMPLATE });
    const backups: unknown[] = [];
    const result = await pushSeoToNuvemshop('500', SEO, { onBeforeWrite: async (changes) => { backups.push(...changes); } });
    expect(result).toMatchObject({ status: 'sent', classification: 'overwrite', sent: ['seo_title', 'seo_description', 'tags'] });
    const put = calls.find((call) => call.method === 'PUT');
    expect(put?.body).toEqual({ seo_title: { pt: SEO.title }, seo_description: { pt: SEO.description }, tags: SEO.tags });
    expect(put?.body).not.toHaveProperty('handle');
    expect(remote.get('500')?.handle).toEqual({ pt: 'url-publicada' });
    expect(backups).toContainEqual({ field: 'seo_title', previous: TEMPLATE.seo_title, next: { pt: SEO.title } });
  });

  it('manual → preserva tudo, sem PUT; vazio → preenche só o vazio', async () => {
    remote.set('501', { id: 501, seo_title: { pt: 'Título escrito pelo operador' }, seo_description: { pt: 'Texto do operador' }, tags: 'tag do operador' });
    const manual = await pushSeoToNuvemshop('501', SEO);
    expect(manual).toMatchObject({ status: 'skipped', classification: 'preserve', sent: [] });
    expect(calls.filter((call) => call.method === 'PUT')).toHaveLength(0);

    remote.set('502', { id: 502, seo_title: { pt: 'Título do operador' }, seo_description: { pt: '' }, tags: '' });
    const fill = await pushSeoToNuvemshop('502', SEO);
    expect(fill).toMatchObject({ status: 'sent', classification: 'fill', sent: ['seo_description', 'tags'], kept: ['seo_title'] });
    expect(remote.get('502')?.seo_title).toEqual({ pt: 'Título do operador' });
  });

  it('dry-run só lê e classifica, sem PUT', async () => {
    remote.set('503', { id: 503, ...TEMPLATE });
    const result = await pushSeoToNuvemshop('503', SEO, { dryRun: true });
    expect(result).toMatchObject({ status: 'planned', classification: 'overwrite' });
    expect(result.planned?.seo_title).toBe(SEO.title);
    expect(calls.filter((call) => call.method === 'PUT')).toHaveLength(0);
  });

  it('lote: preview classifica, envio grava backup e rollback restaura só o que não foi editado depois', async () => {
    await product('8001', '601', TEMPLATE);
    await product('8002', '602', { seo_title: { pt: 'Título manual' }, seo_description: { pt: 'Descrição manual' }, tags: 'manual' });
    await product('8003', '603', TEMPLATE);

    const preview = await previewSeoPush(20);
    expect(preview).toMatchObject({ will_overwrite: 2, will_preserve: 1, will_fill: 0, errors: 0 });
    expect(calls.filter((call) => call.method === 'PUT')).toHaveLength(0);

    const batch = await enqueueSeoPushBatch({ limit: 10 }, null);
    const status = await getSeoPushStatus(batch.batchId);
    expect(status).toMatchObject({ kind: 'push', running: false, total: 3, sent: 2, skipped: 1, failed: 0 });
    const log = await query<{ listing_id: string; field: string; previous_value: unknown }>(
      `SELECT listing_id, field, previous_value FROM seo_overwrite_log WHERE batch_id = $1 ORDER BY listing_id, field`,
      [batch.batchId]
    );
    expect(log.rows).toHaveLength(6);
    expect(log.rows.find((row) => row.listing_id === '601' && row.field === 'seo_title')?.previous_value).toEqual(TEMPLATE.seo_title);
    expect(remote.get('602')?.seo_title).toEqual({ pt: 'Título manual' });

    // Operador editou o título do 603 depois do envio: esse campo não volta.
    remote.set('603', { ...remote.get('603'), seo_title: { pt: 'Editado depois' } });
    const rollback = await startSeoRollback(batch.batchId, null);
    expect(rollback?.queued).toBe(2);
    expect(remote.get('601')).toMatchObject(TEMPLATE);
    expect(remote.get('603')?.seo_title).toEqual({ pt: 'Editado depois' });
    expect(remote.get('603')?.seo_description).toEqual(TEMPLATE.seo_description);
    const rollbackStatus = await getSeoPushStatus(rollback!.batchId);
    expect(rollbackStatus).toMatchObject({ kind: 'rollback', sent: 2, failed: 0 });
    expect(rollbackStatus!.items.map((item) => item.detail).join(' ')).toContain('não restaurados (editados depois): seo_title');
  });

  it('pausa para de alimentar a fila; retomar continua de onde parou', async () => {
    const a = await product('8101', '701', TEMPLATE);
    const suggestion = await query<{ id: string }>(
      `SELECT s.id::text AS id FROM master_products mp JOIN ai_enrichment_suggestions s ON s.product_id = mp.id WHERE mp.erp_id = '8101'`
    );
    const batch = await query<{ id: string }>(
      `INSERT INTO ai_approval_batches (tab, total) VALUES ('seo_nuvemshop', 1) RETURNING id::text AS id`
    );
    const batchId = batch.rows[0].id;
    await query(`INSERT INTO ai_approval_batch_items (batch_id, suggestion_id) VALUES ($1, $2)`, [batchId, suggestion.rows[0].id]);

    expect(await pauseSeoBatch(batchId)).toBe(true);
    expect(await feedSeoBatch(batchId)).toBe(0);
    expect(calls).toHaveLength(0);
    expect((await getSeoPushStatus(batchId))).toMatchObject({ paused: true, processed: 0 });

    expect(await resumeSeoBatch(batchId)).toBe(true);
    expect(await getSeoPushStatus(batchId)).toMatchObject({ status: 'done', processed: 1, sent: 1 });
    expect(a).toBeTruthy();
  });
});
