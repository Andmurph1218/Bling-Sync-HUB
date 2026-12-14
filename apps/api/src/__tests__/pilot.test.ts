import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { DataType, newDb } from 'pg-mem';
import { createApp } from '../app.js';
import { createUser } from '../auth/service.js';
import { loadConnectors } from '../connectors/load.js';
import { OAuthTokenManager } from '../connectors/oauth-token-manager.js';
import { DbPoolLike, query, setPool } from '../db/pool.js';
import { runAllMigrationsUp } from '../db/migrator.js';
import { setRedis } from '../lib/redis.js';
import { setPilotEnvFileForTests } from '../services/pilot.service.js';

const app = createApp();

async function insertProduct(fields: { erpId: string; sku: string; name?: string | null }): Promise<string> {
  const row = await query<{ id: string }>(
    `INSERT INTO master_products (erp_id, erp_sku, name, bling_tipo, product_format, catalog_status, ncm, description)
     VALUES ($1,$2,$3,'P','S','active','12345678','Descrição ok')
     RETURNING id::text AS id`,
    [fields.erpId, fields.sku, fields.name ?? 'Produto']
  );
  return row.rows[0].id;
}

/** Produto com checklist HUB 100% (categoria mapeada, imagem, preço, EAN/NCM ok) e CRE = score. */
async function insertReadyProduct(erpId: string, sku: string, score: number): Promise<string> {
  const productId = await insertProduct({ erpId, sku });
  const category = await query<{ id: string }>(
    `INSERT INTO hub_categories (name) VALUES ($1) RETURNING id`,
    [`Cat ${sku}`]
  );
  await query(`UPDATE master_products SET hub_category_id = $2, erp_category_id = $2, ncm_status='valid', ncm_fiscal_risk=false WHERE id = $1`,
    [productId, category.rows[0].id]);
  await query(`INSERT INTO erp_category_mappings (erp_provider, erp_category_id, channel, channel_category_id) VALUES ('bling', $1, 'nuvemshop', '123456')`, [category.rows[0].id]);
  const map = await query<{ id: string }>(
    `INSERT INTO channel_category_maps (hub_category_id, platform, channel_category_id, channel_category_name)
     VALUES ($1, 'nuvemshop', 'ns-cat', 'Categoria') RETURNING id`,
    [category.rows[0].id]
  );
  await query(
    `INSERT INTO channel_attribute_maps (channel_category_map_id, channel_attribute_id, channel_attribute_name, required, mode, fixed_value)
     VALUES ($1, 'brand', 'Marca', false, 'fixed', 'JH')`,
    [map.rows[0].id]
  );
  await query(
    `INSERT INTO product_images (master_product_id, source_url, url_normalized, source_platform, is_cover_eligible)
     VALUES ($1, 'https://img/x.jpg', 'https://img/x.jpg', 'bling', true)`,
    [productId]
  );
  const v = await query<{ id: string }>(
    `INSERT INTO product_variants (master_product_id, erp_sku, is_default, price, stock, ean_status)
     VALUES ($1, $2, true, 10, 5, 'valid') RETURNING id::text AS id`,
    [productId, sku]
  );
  await query(
    `INSERT INTO stock_warehouses (bling_warehouse_id, name, role, include_in_push)
     VALUES ('DEP-PILOT', 'Depósito Piloto', 'seller', true)
     ON CONFLICT (bling_warehouse_id) DO NOTHING`
  );
  await query(
    `INSERT INTO variant_stock_balances (variant_id, bling_warehouse_id, saldo_fisico, saldo_virtual)
     VALUES ($1, 'DEP-PILOT', 5, 5)`,
    [v.rows[0].id]
  );
  await query(
    `INSERT INTO channel_readiness_scores (master_product_id, variant_id, score_ml, score_ns) VALUES ($1,$2,$3,$3)`,
    [productId, v.rows[0].id, score]
  );
  return productId;
}

describe('piloto de 48h — status de go-live e allowlist', () => {
  let pool: DbPoolLike;
  const cookies = new Map<string, string>();
  const envFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pilot-env-')), '.env');
  const previousFlag = process.env.ENABLE_LIVE_PUBLISHING;
  const previousAllowlist = process.env.LIVE_PUBLISH_ALLOWLIST;
  const previousStoreId = process.env.NUVEMSHOP_STORE_ID;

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
    fs.writeFileSync(envFile, 'ENABLE_LIVE_PUBLISHING=false\n');
    setPilotEnvFileForTests(envFile);
    process.env.NUVEMSHOP_STORE_ID = '6667412';
    await new OAuthTokenManager().upsertToken({
      provider: 'nuvemshop',
      accessToken: 'pilot-test-token',
      refreshToken: null,
      expiresAt: new Date(Date.now() + 3_600_000),
    });
    for (const role of ['admin', 'operator'] as const) {
      const email = `pilot-${role}@test.local`;
      await createUser({ email, name: role, password: 'Test-pil!2026', roles: [role], mustChangePassword: false });
      const login = await request(app).post('/auth/login').send({ email, password: 'Test-pil!2026' });
      const header = login.headers['set-cookie'];
      cookies.set(role, (Array.isArray(header) ? header[0] : header) ?? '');
    }
  });

  afterAll(async () => {
    setPilotEnvFileForTests(null);
    if (previousFlag === undefined) delete process.env.ENABLE_LIVE_PUBLISHING;
    else process.env.ENABLE_LIVE_PUBLISHING = previousFlag;
    if (previousAllowlist === undefined) delete process.env.LIVE_PUBLISH_ALLOWLIST;
    else process.env.LIVE_PUBLISH_ALLOWLIST = previousAllowlist;
    if (previousStoreId === undefined) delete process.env.NUVEMSHOP_STORE_ID;
    else process.env.NUVEMSHOP_STORE_ID = previousStoreId;
    if (pool) await pool.end();
    setPool(null);
  });

  beforeEach(async () => {
    await query(`UPDATE pilot_runs SET status='stopped', stopped_at=now() WHERE status='active'`);
    process.env.ENABLE_LIVE_PUBLISHING = 'false';
    delete process.env.LIVE_PUBLISH_ALLOWLIST;
  });

  it('GET /api/pilot/status expõe os gates do checklist', async () => {
    const res = await request(app).get('/api/pilot/status').set('Cookie', cookies.get('operator')!);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      gates: { backlogOk: true, saneamentoOk: true, warehousesOk: true },
      pilot: { active: false },
    });
    expect(res.body.catalog).toHaveProperty('totalActive');
    expect(res.body.catalog).toHaveProperty('ready100');
    expect(res.body.expansion).toMatchObject({ target: 10 });
    expect(typeof res.body.expansion.eligible).toBe('number');
  });

  it('start seleciona os SKUs 100% + CRE>70, grava a allowlist e registra o piloto', async () => {
    await insertReadyProduct('9001', 'PILOT-1', 85);
    await insertReadyProduct('9002', 'WEAK-1', 40);

    const res = await request(app)
      .post('/api/admin/pilot/start')
      .set('Cookie', cookies.get('admin')!)
      .send({});
    expect(res.status).toBe(200);
    expect(res.body.skus).toContain('PILOT-1');
    expect(res.body.skus).not.toContain('WEAK-1');
    expect(process.env.ENABLE_LIVE_PUBLISHING).toBe('true');
    expect(process.env.LIVE_PUBLISH_ALLOWLIST).toContain('PILOT-1');
    expect(fs.readFileSync(envFile, 'utf8')).toContain('ENABLE_LIVE_PUBLISHING=true');
    expect(fs.readFileSync(envFile, 'utf8')).toContain('LIVE_PUBLISH_ALLOWLIST=PILOT-1');
    // VITEST: createPublishJobs processa o item na hora — o POST real à Nuvemshop falha
    // (sem mock de rede) e vira 'failed'. O que importa aqui: o start enfileirou o SKU.
    const job = await query<{ status: string }>(
      `SELECT status FROM publish_queue pq
       JOIN master_products mp ON mp.id = pq.product_id
       WHERE mp.erp_sku = 'PILOT-1' AND pq.channel = 'nuvemshop'`
    );
    expect(job.rows).toHaveLength(1);
    const run = await query<{ skus: unknown }>(`SELECT skus FROM pilot_runs WHERE status='active'`);
    const skus = typeof run.rows[0].skus === 'string' ? JSON.parse(run.rows[0].skus) : run.rows[0].skus;
    expect(skus).toContain('PILOT-1');
  });

  it('start é idempotente: piloto em andamento devolve 409', async () => {
    const first = await request(app).post('/api/admin/pilot/start').set('Cookie', cookies.get('admin')!).send({});
    expect(first.status).toBe(200);
    const second = await request(app).post('/api/admin/pilot/start').set('Cookie', cookies.get('admin')!).send({});
    expect(second.status).toBe(409);
    expect(second.body.error).toBe('already_running');
  });

  it('stop desliga a flag e fecha o piloto', async () => {
    await request(app).post('/api/admin/pilot/start').set('Cookie', cookies.get('admin')!).send({});
    const res = await request(app).post('/api/admin/pilot/stop').set('Cookie', cookies.get('admin')!).send({});
    expect(res.status).toBe(200);
    expect(process.env.ENABLE_LIVE_PUBLISHING).toBe('false');
    expect(fs.readFileSync(envFile, 'utf8')).toContain('ENABLE_LIVE_PUBLISHING=false');
    const run = await query(`SELECT count(*)::int c FROM pilot_runs WHERE status='active'`);
    expect(run.rows[0].c).toBe(0);
  });

  it('start recusa quando o saneamento tem pendência frágil', async () => {
    const fragileProduct = await insertProduct({ erpId: '9003', sku: 'FRAG-1' });
    await query(
      `INSERT INTO catalog_fragile_candidates (product_id, criteria_count, criteria, status) VALUES ($1, 3, '[]', 'pending')`,
      [fragileProduct]
    );
    const res = await request(app).post('/api/admin/pilot/start').set('Cookie', cookies.get('admin')!).send({});
    expect(res.status).toBe(422);
    expect(res.body.error).toBe('gates_not_met');
  });

  it('start com limit=1 e force ignora gates e seleciona só 1 SKU', async () => {
    const fragileProduct = await insertProduct({ erpId: '9010', sku: 'FRAG-2' });
    await query(
      `INSERT INTO catalog_fragile_candidates (product_id, criteria_count, criteria, status) VALUES ($1, 3, '[]', 'pending')`,
      [fragileProduct]
    );
    const res = await request(app)
      .post('/api/admin/pilot/start')
      .set('Cookie', cookies.get('admin')!)
      .send({ limit: 1, force: true });
    expect(res.status).toBe(200);
    expect(res.body.skus).toHaveLength(1);
    expect(res.body.skus).toContain('PILOT-1');
    expect(process.env.LIVE_PUBLISH_ALLOWLIST).toBe('PILOT-1');
    const run = await query(`UPDATE pilot_runs SET status='stopped', stopped_at=now() WHERE status='active'`);
    await query(`DELETE FROM catalog_fragile_candidates WHERE product_id = $1`, [fragileProduct]);
    expect(run.rowCount).toBe(1);
  });

  it('expand sem piloto ativo devolve 409; com piloto, mescla SKU novo na allowlist', async () => {
    const idle = await request(app).post('/api/admin/pilot/expand').set('Cookie', cookies.get('admin')!).send({});
    expect(idle.status).toBe(409);
    expect(idle.body.error).toBe('not_running');

    await request(app).post('/api/admin/pilot/start').set('Cookie', cookies.get('admin')!).send({ limit: 1, force: true });
    // Sem SKU novo elegível → 422 (PILOT-1 já está na allowlist).
    const none = await request(app).post('/api/admin/pilot/expand').set('Cookie', cookies.get('admin')!).send({});
    expect(none.status).toBe(422);
    expect(none.body.error).toBe('no_skus');

    await insertReadyProduct('9011', 'PILOT-2', 88);
    const res = await request(app).post('/api/admin/pilot/expand').set('Cookie', cookies.get('admin')!).send({});
    expect(res.status).toBe(200);
    expect(res.body.added).toContain('PILOT-2');
    expect(res.body.skus).toContain('PILOT-1');
    expect(res.body.skus).toContain('PILOT-2');
    expect(process.env.LIVE_PUBLISH_ALLOWLIST).toContain('PILOT-2');
    expect(fs.readFileSync(envFile, 'utf8')).toContain('PILOT-2');
    const queuedJob = await query<{ status: string }>(
      `SELECT status FROM publish_queue pq
       JOIN master_products mp ON mp.id = pq.product_id
       WHERE mp.erp_sku = 'PILOT-2' AND pq.channel = 'nuvemshop'`
    );
    expect(queuedJob.rows).toHaveLength(1);
    const run = await query<{ skus: unknown }>(`SELECT skus FROM pilot_runs WHERE status='active'`);
    expect(run.rows[0].skus).toContain('PILOT-2');
  });

  it('operador não inicia o piloto', async () => {
    const res = await request(app).post('/api/admin/pilot/start').set('Cookie', cookies.get('operator')!).send({});
    expect(res.status).toBe(403);
  });
});
