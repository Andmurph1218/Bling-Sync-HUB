import { afterAll, beforeAll, describe, expect, it } from 'vitest';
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
import { GeminiEnrichmentService } from '../services/gemini-enrichment.service.js';
import {
  processDedupJob,
  selectDedupPairs,
  setAiEnrichmentEnqueueForTests,
} from '../queues/ai-enrichment-worker.js';
import {
  processFragileJob,
  selectFragileCandidates,
} from '../services/fragile-catalog.service.js';

const app = createApp();

class ScriptedGemini {
  readonly prompts: string[] = [];
  constructor(private readonly text: string) {}
  async generate(prompt: string): Promise<string> {
    this.prompts.push(prompt);
    return this.text;
  }
}

async function insertProduct(fields: {
  erpId: string; sku: string; name?: string | null; description?: string | null;
  archived?: boolean;
}): Promise<string> {
  const row = await query<{ id: string }>(
    `INSERT INTO master_products (
       erp_id, erp_sku, name, description, bling_tipo, product_format, archived_at, catalog_status
     ) VALUES ($1,$2,$3,$4,'P','S',$5,'active')
     RETURNING id::text AS id`,
    [fields.erpId, fields.sku, fields.name ?? 'Produto', fields.description ?? null,
     fields.archived ? new Date().toISOString() : null]
  );
  return row.rows[0].id;
}

async function insertVariant(productId: string, fields: { sku: string; price?: number | null; stock?: number | null }): Promise<void> {
  await query(
    `INSERT INTO product_variants (master_product_id, erp_sku, is_default, price, stock)
     VALUES ($1, $2, true, $3, $4)`,
    [productId, fields.sku, fields.price ?? null, fields.stock ?? null]
  );
}

async function insertImage(productId: string): Promise<void> {
  await query(
    `INSERT INTO product_images (master_product_id, source_url, url_normalized, source_platform, is_cover_eligible)
     VALUES ($1, 'https://x/img.jpg', 'https://x/img.jpg', 'bling', true)`,
    [productId]
  );
}

describe('saneamento do catálogo — duplicidades e cadastros frágeis', () => {
  let pool: DbPoolLike;
  const cookies = new Map<string, string>();
  const previousErp = process.env.ACTIVE_ERP;
  const erpCalls: Array<{ erpId: string; data: unknown }> = [];
  let deleteStatusForTests = 204;

  const dupService = new GeminiEnrichmentService(
    new ScriptedGemini('{"duplicado":true,"justificativa":"mesmo produto físico"}') as never
  );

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
    process.env.ACTIVE_ERP = 'test-saneamento-erp';
    registerErpConnector('test-saneamento-erp', () => ({
      id: 'test-saneamento-erp',
      updateProductData: async (erpId: string, data: unknown) => { erpCalls.push({ erpId, data }); },
      deleteProduct: async (erpId: string) => { erpCalls.push({ erpId, data: 'delete' }); return { status: deleteStatusForTests }; },
      inactivateProduct: async (erpId: string) => { erpCalls.push({ erpId, data: 'inactivate' }); },
    } as unknown as ErpConnector));
    for (const role of ['admin', 'operator'] as const) {
      const email = `san-${role}@test.local`;
      await createUser({ email, name: role, password: 'Test-san!2026', roles: [role], mustChangePassword: false });
      const login = await request(app).post('/auth/login').send({ email, password: 'Test-san!2026' });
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

  it('seleciona um alerta canônico por par espelhado (sem analisar o par duas vezes)', async () => {
    const a = await insertProduct({ erpId: '100', sku: 'DUP-A', name: 'Protetor ATL-389 150V' });
    const b = await insertProduct({ erpId: '200', sku: 'DUP-B', name: 'Protetor Contra Surtos 150V' });
    // Par espelhado: dois alertas 'open', um por produto.
    await query(`INSERT INTO duplicate_alerts (product_id, conflict_type, external_id, status) VALUES ($1,'erp_sku','200','open')`, [a]);
    await query(`INSERT INTO duplicate_alerts (product_id, conflict_type, external_id, status) VALUES ($1,'erp_sku','100','open')`, [b]);

    const pairs = await selectDedupPairs();
    expect(pairs).toHaveLength(1);
    expect(pairs[0].productId).toBe(a); // erp_id '100' < '200' → alerta de A é o canônico
  });

  it('o job de dedup grava o veredito da IA no alerta e no espelho', async () => {
    const a = await insertProduct({ erpId: '110', sku: 'DUP-C', name: 'Cabo 4mm 400 graus' });
    const b = await insertProduct({ erpId: '210', sku: 'DUP-D', name: 'Cabo hibrido alta temperatura 4mm' });
    const alertA = await query<{ id: string }>(
      `INSERT INTO duplicate_alerts (product_id, conflict_type, external_id, status) VALUES ($1,'erp_ean','210','open') RETURNING id::text AS id`, [a]);
    await query(`INSERT INTO duplicate_alerts (product_id, conflict_type, external_id, status) VALUES ($1,'erp_ean','110','open')`, [b]);

    const result = await processDedupJob(alertA.rows[0].id, dupService as never);
    expect(result.verdict).toBe('same_product');

    const rows = await query<{ product_id: string; ai_verdict: string; ai_justification: string }>(
      `SELECT product_id::text AS product_id, ai_verdict, ai_justification
       FROM duplicate_alerts WHERE product_id IN ($1, $2) ORDER BY product_id`,
      [a, b]);
    expect(rows.rows).toHaveLength(2);
    for (const row of rows.rows) {
      expect(row.ai_verdict).toBe('same_product');
      expect(row.ai_justification).toContain('mesmo produto');
    }
  });

  it('pré-filtro SQL: só vai ao Gemini quem bate 3+ critérios de fragilidade', async () => {
    // Frágil: preço 0, estoque 0, sem imagem, nome = SKU mascarado → 4 critérios.
    const fragile = await insertProduct({ erpId: '300', sku: 'XYZ123', name: 'XYZ123' });
    await insertVariant(fragile, { sku: 'XYZ123', price: 0, stock: 0 });
    // Saudável: tem preço, estoque e imagem → 0 critérios.
    const healthy = await insertProduct({ erpId: '301', sku: 'OK-1', name: 'Protetor de surtos Intelli 150V' });
    await insertVariant(healthy, { sku: 'OK-1', price: 99.9, stock: 5 });
    await insertImage(healthy);

    const candidates = await selectFragileCandidates(100);
    const ids = candidates.map((c) => c.productId);
    expect(ids).toContain(fragile);
    expect(ids).not.toContain(healthy);
    expect(candidates.find((c) => c.productId === fragile)?.criteria).toHaveLength(4);
  });

  it('classifyFragile grava o veredito Descartável/Útil da IA', async () => {
    const productId = await insertProduct({ erpId: '310', sku: 'TST001', name: 'TST001' });
    await insertVariant(productId, { sku: 'TST001', price: 0, stock: 0 });
    const fragileService = new GeminiEnrichmentService(
      new ScriptedGemini('{"descartavel":true,"justificativa":"parece cadastro de teste"}') as never
    );
    const result = await processFragileJob(productId, fragileService as never);
    expect(result.verdict).toBe('disposable');

    const row = await query<{ ai_verdict: string; status: string }>(
      `SELECT ai_verdict, status FROM catalog_fragile_candidates WHERE product_id = $1`, [productId]);
    expect(row.rows[0]).toMatchObject({ ai_verdict: 'disposable', status: 'pending' });
  });

  it('resolver duplicidade com mestre: arquiva o outro, alerta vira merged/resolved', async () => {
    const master = await insertProduct({ erpId: '400', sku: 'MST-1', name: 'Produto mestre' });
    const dup = await insertProduct({ erpId: '401', sku: 'MST-1B', name: 'Produto duplicado' });
    const alertMaster = await query<{ id: string }>(
      `INSERT INTO duplicate_alerts (product_id, conflict_type, external_id, status) VALUES ($1,'erp_sku','401','open') RETURNING id::text AS id`, [master]);
    await query(`INSERT INTO duplicate_alerts (product_id, conflict_type, external_id, status) VALUES ($1,'erp_sku','400','open')`, [dup]);

    const res = await request(app)
      .post(`/api/duplicates/${alertMaster.rows[0].id}/resolve`)
      .set('Cookie', cookies.get('admin')!)
      .send({ action: 'archive', archiveProductId: dup });
    expect(res.status).toBe(200);

    const archived = await query<{ archived_at: string | null }>(
      `SELECT archived_at FROM master_products WHERE id = $1`, [dup]);
    expect(archived.rows[0].archived_at).not.toBeNull();

    const alerts = await query<{ product_id: string; status: string }>(
      `SELECT product_id::text AS product_id, status FROM duplicate_alerts ORDER BY external_id`);
    const byProduct = new Map(alerts.rows.map((r) => [r.product_id, r.status]));
    expect(byProduct.get(dup)).toBe('merged');
    expect(byProduct.get(master)).toBe('resolved');
  });

  it('arquivar em lote só toca o ERP quando o admin pede inativação', async () => {
    const p1 = await insertProduct({ erpId: '500', sku: 'FRG-1', name: 'FRG-1' });
    const p2 = await insertProduct({ erpId: '501', sku: 'FRG-2', name: 'FRG-2' });
    for (const pid of [p1, p2]) {
      await query(`INSERT INTO catalog_fragile_candidates (product_id, criteria_count, criteria, ai_verdict)
                   VALUES ($1, 4, '["price","stock","image","name"]', 'disposable')`, [pid]);
    }

    const before = erpCalls.length;
    // Operador não pode inativar no ERP — flag ignorado → 403.
    const forbidden = await request(app)
      .post('/api/admin/ai/saneamento/archive')
      .set('Cookie', cookies.get('operator')!)
      .send({ productIds: [p1], inactivateInErp: true });
    expect(forbidden.status).toBe(403);

    // Admin com flag desligado: archive local, zero chamadas ao ERP.
    const res = await request(app)
      .post('/api/admin/ai/saneamento/archive')
      .set('Cookie', cookies.get('admin')!)
      .send({ productIds: [p1, p2] });
    expect(res.status).toBe(200);
    expect(res.body.archived).toBe(2);
    expect(erpCalls.length).toBe(before);

    const state = await query<{ archived: boolean; status: string }>(
      `SELECT (mp.archived_at IS NOT NULL) AS archived, c.status
       FROM catalog_fragile_candidates c JOIN master_products mp ON mp.id = c.product_id
       WHERE c.product_id IN ($1, $2)`,
      [p1, p2]);
    for (const row of state.rows) {
      expect(row.archived).toBe(true);
      expect(row.status).toBe('archived');
    }
  });

  it('inactivateInErp do admin chama updateProductData com status inativo', async () => {
    const p = await insertProduct({ erpId: '510', sku: 'FRG-3', name: 'FRG-3' });
    const before = erpCalls.length;
    const res = await request(app)
      .post('/api/admin/ai/saneamento/archive')
      .set('Cookie', cookies.get('admin')!)
      .send({ productIds: [p], inactivateInErp: true });
    expect(res.status).toBe(200);
    expect(erpCalls.length).toBe(before + 1);
    expect(erpCalls[erpCalls.length - 1]).toMatchObject({ erpId: '510' });
    expect((erpCalls[erpCalls.length - 1].data as { status?: string }).status).toBe('I');
  });

  it('"Confirmar que são Diferentes" resolve o par sem arquivar nenhum produto', async () => {
    const a = await insertProduct({ erpId: '600', sku: 'DIF-A', name: 'Produto A' });
    const b = await insertProduct({ erpId: '601', sku: 'DIF-B', name: 'Produto B' });
    const alertA = await query<{ id: string }>(
      `INSERT INTO duplicate_alerts (product_id, conflict_type, external_id, status) VALUES ($1,'erp_sku','601','open') RETURNING id::text AS id`, [a]);
    await query(`INSERT INTO duplicate_alerts (product_id, conflict_type, external_id, status) VALUES ($1,'erp_sku','600','open')`, [b]);

    const res = await request(app)
      .post(`/api/duplicates/${alertA.rows[0].id}/resolve`)
      .set('Cookie', cookies.get('operator')!)
      .send({ action: 'dismiss' });
    expect(res.status).toBe(200);

    const alerts = await query<{ status: string }>(
      `SELECT status FROM duplicate_alerts WHERE product_id IN ($1, $2)`, [a, b]);
    expect(alerts.rows.every((row) => row.status === 'resolved')).toBe(true);

    const products = await query<{ archived_at: string | null }>(
      `SELECT archived_at FROM master_products WHERE id IN ($1, $2)`, [a, b]);
    expect(products.rows.every((row) => row.archived_at === null)).toBe(true);
  });

  it('dismiss-queue fecha as cartas abertas da fila sem reprocessar', async () => {
    await query(
      `INSERT INTO dead_letters (queue, payload, error, attempts) VALUES ('push_jobs', '{"pushJobId":"x"}', 'boom', 2)`,
      []
    );
    const res = await request(app)
      .post('/api/dead-letters/dismiss-queue')
      .set('Cookie', cookies.get('operator')!)
      .send({ queue: 'push_jobs' });
    expect(res.status).toBe(200);
    expect(res.body.dismissed).toBe(1);
    expect(res.body.failedJobsRemoved).toBe(0); // push_jobs não é BullMQ — nada no Redis

    const status = await query<{ status: string }>(
      `SELECT status FROM dead_letters WHERE queue = 'push_jobs'`, []);
    expect(status.rows[0].status).toBe('dismissed');
  });

  it('dismiss-batch resolve pares selecionados sem arquivar nada', async () => {
    const a = await insertProduct({ erpId: '700', sku: 'DB-A', name: 'Par A' });
    const b = await insertProduct({ erpId: '701', sku: 'DB-B', name: 'Par B' });
    const c = await insertProduct({ erpId: '702', sku: 'DB-C', name: 'Par C' });
    const d = await insertProduct({ erpId: '703', sku: 'DB-D', name: 'Par D' });
    const alertA = await query<{ id: string }>(
      `INSERT INTO duplicate_alerts (product_id, conflict_type, external_id, status) VALUES ($1,'erp_sku','701','open') RETURNING id::text AS id`, [a]);
    await query(`INSERT INTO duplicate_alerts (product_id, conflict_type, external_id, status) VALUES ($1,'erp_sku','700','open')`, [b]);
    const alertC = await query<{ id: string }>(
      `INSERT INTO duplicate_alerts (product_id, conflict_type, external_id, status) VALUES ($1,'erp_sku','703','open') RETURNING id::text AS id`, [c]);
    await query(`INSERT INTO duplicate_alerts (product_id, conflict_type, external_id, status) VALUES ($1,'erp_sku','702','open')`, [d]);

    const res = await request(app)
      .post('/api/duplicates/dismiss-batch')
      .set('Cookie', cookies.get('operator')!)
      .send({ ids: [alertA.rows[0].id, alertC.rows[0].id] });
    expect(res.status).toBe(200);
    expect(res.body.dismissed).toBe(2);

    const alerts = await query<{ status: string }>(
      `SELECT status FROM duplicate_alerts WHERE product_id IN ($1,$2,$3,$4)`, [a, b, c, d]);
    expect(alerts.rows.every((row) => row.status === 'resolved')).toBe(true);
    const products = await query<{ archived_at: string | null }>(
      `SELECT archived_at FROM master_products WHERE id IN ($1,$2,$3,$4)`, [a, b, c, d]);
    expect(products.rows.every((row) => row.archived_at === null)).toBe(true);
  });

  it('dismiss-different limpa só os pares que a IA marcou como diferentes', async () => {
    const a = await insertProduct({ erpId: '710', sku: 'DD-A', name: 'Dif A' });
    const b = await insertProduct({ erpId: '711', sku: 'DD-B', name: 'Dif B' });
    const s = await insertProduct({ erpId: '712', sku: 'DD-C', name: 'Same C' });
    const t = await insertProduct({ erpId: '713', sku: 'DD-D', name: 'Same D' });
    await query(`INSERT INTO duplicate_alerts (product_id, conflict_type, external_id, status, ai_verdict) VALUES ($1,'erp_sku','711','open','different')`, [a]);
    await query(`INSERT INTO duplicate_alerts (product_id, conflict_type, external_id, status, ai_verdict) VALUES ($1,'erp_sku','710','open','different')`, [b]);
    await query(`INSERT INTO duplicate_alerts (product_id, conflict_type, external_id, status, ai_verdict) VALUES ($1,'erp_sku','713','open','same_product')`, [s]);
    await query(`INSERT INTO duplicate_alerts (product_id, conflict_type, external_id, status, ai_verdict) VALUES ($1,'erp_sku','712','open','same_product')`, [t]);

    const res = await request(app)
      .post('/api/duplicates/dismiss-different')
      .set('Cookie', cookies.get('operator')!);
    expect(res.status).toBe(200);
    expect(res.body.resolved).toBe(2);

    const remaining = await query<{ product_id: string; status: string }>(
      `SELECT product_id::text AS product_id, status FROM duplicate_alerts
       WHERE product_id IN ($1,$2,$3,$4)`, [a, b, s, t]);
    const byProduct = new Map(remaining.rows.map((r) => [r.product_id, r.status]));
    expect(byProduct.get(a)).toBe('resolved');
    expect(byProduct.get(b)).toBe('resolved');
    expect(byProduct.get(s)).toBe('open');
    expect(byProduct.get(t)).toBe('open');
  });

  it('merge-batch arquiva o lado escolhido e recusa pares que a IA não confirmou', async () => {
    const s1 = await insertProduct({ erpId: '720', sku: 'MB-1', name: 'Mesmo 1' });
    const s2 = await insertProduct({ erpId: '721', sku: 'MB-2', name: 'Mesmo 2' });
    const d1 = await insertProduct({ erpId: '722', sku: 'MB-3', name: 'Diferente 3' });
    const d2 = await insertProduct({ erpId: '723', sku: 'MB-4', name: 'Diferente 4' });
    const alertSame = await query<{ id: string }>(
      `INSERT INTO duplicate_alerts (product_id, conflict_type, external_id, status, ai_verdict) VALUES ($1,'erp_sku','721','open','same_product') RETURNING id::text AS id`, [s1]);
    await query(`INSERT INTO duplicate_alerts (product_id, conflict_type, external_id, status, ai_verdict) VALUES ($1,'erp_sku','720','open','same_product')`, [s2]);
    const alertDiff = await query<{ id: string }>(
      `INSERT INTO duplicate_alerts (product_id, conflict_type, external_id, status, ai_verdict) VALUES ($1,'erp_sku','723','open','different') RETURNING id::text AS id`, [d1]);
    await query(`INSERT INTO duplicate_alerts (product_id, conflict_type, external_id, status, ai_verdict) VALUES ($1,'erp_sku','722','open','different')`, [d2]);

    const res = await request(app)
      .post('/api/duplicates/merge-batch')
      .set('Cookie', cookies.get('operator')!)
      .send({ pairs: [
        { alertId: alertSame.rows[0].id, archiveProductId: s2 },
        { alertId: alertDiff.rows[0].id, archiveProductId: d2 }, // trava: different não pode mesclar
      ] });
    expect(res.status).toBe(200);
    expect(res.body.merged).toBe(1);
    expect(res.body.skipped).toBe(1);

    const archived = await query<{ id: string; arch: boolean }>(
      `SELECT id::text AS id, (archived_at IS NOT NULL) AS arch FROM master_products WHERE id IN ($1,$2,$3,$4)`, [s1, s2, d1, d2]);
    const byId = new Map(archived.rows.map((r) => [r.id, r.arch]));
    expect(byId.get(s2)).toBe(true);
    expect(byId.get(s1)).toBe(false);
    expect(byId.get(d2)).toBe(false);

    const alerts = await query<{ product_id: string; status: string }>(
      `SELECT product_id::text AS product_id, status FROM duplicate_alerts WHERE product_id IN ($1,$2,$3,$4)`, [s1, s2, d1, d2]);
    const byProduct = new Map(alerts.rows.map((r) => [r.product_id, r.status]));
    expect(byProduct.get(s2)).toBe('merged');
    expect(byProduct.get(s1)).toBe('resolved');
    expect(byProduct.get(d1)).toBe('open');
    expect(byProduct.get(d2)).toBe('open');
  });

  it('archive-disposable arquiva só os candidatos marcados pela IA, sem tocar o ERP', async () => {
    const trash = await insertProduct({ erpId: '800', sku: 'DSP-1', name: 'DSP-1' });
    const keep = await insertProduct({ erpId: '801', sku: 'KEP-1', name: 'Produto que vale manter' });
    await query(`INSERT INTO catalog_fragile_candidates (product_id, criteria_count, criteria, ai_verdict)
                 VALUES ($1, 4, '["price","stock","image","name"]', 'disposable')`, [trash]);
    await query(`INSERT INTO catalog_fragile_candidates (product_id, criteria_count, criteria, ai_verdict)
                 VALUES ($1, 3, '["price","stock","image"]', 'useful')`, [keep]);

    const before = erpCalls.length;
    const res = await request(app)
      .post('/api/admin/ai/saneamento/archive-disposable')
      .set('Cookie', cookies.get('admin')!)
      .send({});
    expect(res.status).toBe(200);
    expect(res.body.archived).toBeGreaterThanOrEqual(1); // há outro 'disposable' pendente de teste anterior
    expect(res.body.erpCalls).toBe(0);
    expect(erpCalls.length).toBe(before);

    const state = await query<{ id: string; archived: boolean }>(
      `SELECT id::text AS id, (archived_at IS NOT NULL) AS archived FROM master_products WHERE id IN ($1,$2)`, [trash, keep]);
    const byId = new Map(state.rows.map((r) => [r.id, r.archived]));
    expect(byId.get(trash)).toBe(true);
    expect(byId.get(keep)).toBe(false);
  });

  it('enrich-useful-batch enfileira só os úteis pendentes, nunca os descartáveis', async () => {
    const collected: string[] = [];
    setAiEnrichmentEnqueueForTests(async (productId) => { collected.push(productId); });
    try {
      const useful = await insertProduct({ erpId: '900', sku: 'USF-1', name: 'Produto útil sem dados' });
      const disposable = await insertProduct({ erpId: '901', sku: 'DIS-2', name: 'DIS-2' });
      await query(`INSERT INTO catalog_fragile_candidates (product_id, criteria_count, criteria, ai_verdict)
                   VALUES ($1, 3, '["price","stock","image"]', 'useful')`, [useful]);
      await query(`INSERT INTO catalog_fragile_candidates (product_id, criteria_count, criteria, ai_verdict)
                   VALUES ($1, 4, '["price","stock","image","name"]', 'disposable')`, [disposable]);

      const res = await request(app)
        .post('/api/admin/ai/enrich-useful-batch')
        .set('Cookie', cookies.get('admin')!)
        .send({});
      expect(res.status).toBe(202);
      expect(res.body.queued).toBeGreaterThanOrEqual(1);
      expect(collected).toContain(useful);
      expect(collected).not.toContain(disposable);
    } finally {
      setAiEnrichmentEnqueueForTests(null);
    }
  });

  it('enrich-batch-catalog enfileira só quem falta NCM ou descrição (ignora completos e arquivados)', async () => {
    const collected: string[] = [];
    setAiEnrichmentEnqueueForTests(async (productId) => { collected.push(productId); });
    try {
      const missing = await insertProduct({ erpId: '001', sku: 'MISS-1', name: 'Produto sem ncm' });
      const full = await insertProduct({ erpId: '002', sku: 'FULL-1', name: 'Produto completo' });
      await query(`UPDATE master_products SET ncm = '12345678', description = 'Descrição completa', seo_slug = 'produto-completo' WHERE id = $1`, [full]);
      await query(
        `INSERT INTO ai_enrichment_suggestions (product_id, suggested_name, status, reviewed_at) VALUES ($1, 'X', 'approved', $2)`,
        [full, new Date(Date.now() - 60 * 86_400_000).toISOString()]
      );
      const archived = await insertProduct({ erpId: '003', sku: 'ARC-1', name: 'Arquivado', archived: true });

      const res = await request(app)
        .post('/api/admin/ai/enrich-batch-catalog')
        .set('Cookie', cookies.get('admin')!)
        .send({});
      expect(res.status).toBe(202);
      expect(collected).toContain(missing);
      expect(collected).not.toContain(full);
      expect(collected).not.toContain(archived);
    } finally {
      setAiEnrichmentEnqueueForTests(null);
    }
  });

  it('queue-health responde com contadores da fila e sugestões pendentes', async () => {
    const res = await request(app).get('/api/admin/ai/queue-health').set('Cookie', cookies.get('admin')!);
    expect(res.status).toBe(200);
    expect(res.body.queue).toBe('ai-enrichment-queue');
    expect(res.body.pendingSuggestions).toHaveProperty('total');
    expect(res.body.pendingSuggestions).toHaveProperty('with_ncm');
    expect(Array.isArray(res.body.deadLetters)).toBe(true);
  }, 15_000);

  it('GET /api/ai/backlog resume pendências sem contar arquivados', async () => {
    const res = await request(app).get('/api/ai/backlog').set('Cookie', cookies.get('admin')!);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      totalActive: expect.any(Number),
      missingNcm: expect.any(Number),
      missingDescription: expect.any(Number),
      pendingSuggestions: expect.any(Number),
      backlog: expect.any(Number),
      progressPct: expect.any(Number),
    });
    expect(res.body.missingNcm).toBeGreaterThan(0); // os produtos do fixture não têm NCM
    expect(res.body.progressPct).toBeLessThanOrEqual(100);
  });

  async function insertKitFormato(erpId: string, sku: string, name: string, formato: string | null): Promise<string> {
    const id = await insertProduct({ erpId, sku, name });
    if (formato !== null) {
      await query(`UPDATE master_products SET last_bling_snapshot = $1::jsonb WHERE id = $2`,
        [JSON.stringify({ formato }), id]);
    }
    return id;
  }

  it('kits/cleanup dry_run lista kits com formato S/V sem chamar o ERP', async () => {
    await insertKitFormato('7701', 'KIT-1', 'Kit 5 un. Lâmpada Infravermelha 127V', 'S');
    const before = erpCalls.length;
    const res = await request(app)
      .post('/api/admin/kits/cleanup?dry_run=true')
      .set('Cookie', cookies.get('admin')!)
      .send({});
    expect(res.status).toBe(200);
    expect(res.body.dryRun).toBe(true);
    expect(res.body.total).toBeGreaterThanOrEqual(1);
    expect(res.body.items.every((item: { outcome: string; plannedAction: string }) =>
      item.outcome === 'pending' && item.plannedAction === 'inactivate')).toBe(true);
    expect(res.body.items.find((i: { erpId: string }) => i.erpId === '7701').formato).toBe('S');
    expect(erpCalls.length).toBe(before); // zero chamadas ao ERP
  });

  it('kits/cleanup inativa (nunca DELETE) e arquiva localmente', async () => {
    const kit = await insertKitFormato('7702', 'KIT-2', 'Kit 2 unidades promoção', 'V');
    const res = await request(app)
      .post('/api/admin/kits/cleanup')
      .set('Cookie', cookies.get('admin')!)
      .send({ limit: 50 });
    expect(res.status).toBe(200);
    const item = res.body.items.find((i: { erpId: string }) => i.erpId === '7702');
    expect(item.outcome).toBe('inactivated');
    expect(erpCalls.some((c) => c.erpId === '7702' && c.data === 'inactivate')).toBe(true);
    expect(erpCalls.some((c) => c.data === 'delete')).toBe(false); // nenhum DELETE em hipótese alguma
    const row = await query<{ archived: boolean }>(
      `SELECT (archived_at IS NOT NULL) AS archived FROM master_products WHERE id = $1`, [kit]);
    expect(row.rows[0]?.archived).toBe(true);
  });

  it('kits/cleanup ignora kits com formato E (estrutura real)', async () => {
    await insertKitFormato('7706', 'KIT-E', 'Kit estrutural correto', 'E');
    const res = await request(app)
      .post('/api/admin/kits/cleanup?dry_run=true')
      .set('Cookie', cookies.get('admin')!)
      .send({ limit: 200 });
    expect(res.body.items.some((i: { erpId: string }) => i.erpId === '7706')).toBe(false);
  });

  it('kits/cleanup ignora nome com "kit" sem snapshot de formato S/V', async () => {
    await insertKitFormato('7707', 'KIT-NULL', 'Produto kit sem snapshot', null);
    const res = await request(app)
      .post('/api/admin/kits/cleanup?dry_run=true')
      .set('Cookie', cookies.get('admin')!)
      .send({ limit: 200 });
    expect(res.body.items.some((i: { erpId: string }) => i.erpId === '7707')).toBe(false);
  });

  it('kits/cleanup pega "kit" seguido de dígito (Kit4, kit100)', async () => {
    await insertKitFormato('7710', 'K4', 'Kit4 Tampa Poliwetzel Pvc Cega', 'S');
    const res = await request(app)
      .post('/api/admin/kits/cleanup?dry_run=true')
      .set('Cookie', cookies.get('admin')!)
      .send({ limit: 200 });
    expect(res.body.items.some((i: { erpId: string }) => i.erpId === '7710')).toBe(true);
  });

  it('kits/cleanup ignora "kit" embutido em marca/part number (Eletrokit, Spl21kit, Makita)', async () => {
    await insertKitFormato('7708', 'EKT-1', 'Conector Cinza Eletrokit', 'S');
    await insertKitFormato('7709', 'SPL-1', 'Tomada Spl21kit S2116', 'S');
    await insertKitFormato('7711', '5902b', 'Protetor Movel Serra Makita 5902b', 'S');
    const res = await request(app)
      .post('/api/admin/kits/cleanup?dry_run=true')
      .set('Cookie', cookies.get('admin')!)
      .send({ limit: 200 });
    expect(res.body.items.some((i: { erpId: string }) => i.erpId === '7708')).toBe(false);
    expect(res.body.items.some((i: { erpId: string }) => i.erpId === '7709')).toBe(false);
    expect(res.body.items.some((i: { erpId: string }) => i.erpId === '7711')).toBe(false);
  });

  it('kits/cleanup não chama produtos sem "kit" no nome', async () => {
    await insertKitFormato('7704', 'NRM-1', 'Produto normal qualquer', 'S');
    const res = await request(app)
      .post('/api/admin/kits/cleanup?dry_run=true')
      .set('Cookie', cookies.get('admin')!)
      .send({ limit: 200 });
    expect(res.body.items.some((i: { erpId: string }) => i.erpId === '7704')).toBe(false);
  });

  it('GET saneamento lista pares com veredito e frágeis pendentes', async () => {
    const res = await request(app).get('/api/admin/ai/saneamento').set('Cookie', cookies.get('admin')!);
    expect(res.status).toBe(200);
    expect(Array.isArray(res.body.duplicates)).toBe(true);
    expect(Array.isArray(res.body.fragile)).toBe(true);
    expect(res.body.fragile.length).toBeGreaterThan(0);
  });
});
