import crypto from 'node:crypto';
import request from 'supertest';
import { DataType, newDb } from 'pg-mem';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp } from '../app.js';
import { createUser } from '../auth/service.js';
import { ErpConnector } from '../connectors/strategy/types.js';
import { DbPoolLike, query, setPool } from '../db/pool.js';
import { runAllMigrationsUp } from '../db/migrator.js';
import { setRedis } from '../lib/redis.js';
import { invalidateBrokenFormatCache, setCleanupConnectorForTests } from '../services/broken-format.service.js';

describe('cadastro quebrado no Bling', () => {
  const app = createApp();
  let pool: DbPoolLike;
  const cookies = new Map<string, string>();
  const calls: string[] = [];
  /** erpId → status do DELETE; inativação falha para os ids em `inactivateFails`. */
  const deleteStatus = new Map<string, number>();
  const inactivateFails = new Set<string>();
  const ids: Record<string, string> = {};

  const connector = {
    deleteProduct: async (erpId: string) => {
      calls.push(`DELETE ${erpId}`);
      return { status: deleteStatus.get(erpId) ?? 204 };
    },
    inactivateProduct: async (erpId: string) => {
      calls.push(`INATIVAR ${erpId}`);
      if (inactivateFails.has(erpId)) throw new Error('Bling recusou a situação');
    },
  } as unknown as ErpConnector;

  async function product(key: string, erpId: string, snapshot: unknown, snapshotAt = '2026-12-10T00:00:00Z'): Promise<string> {
    const row = await query<{ id: string }>(
      `INSERT INTO master_products (erp_id, erp_sku, name, bling_tipo, product_format, last_bling_snapshot, erp_snapshot_at)
       VALUES ($1, $2, $3, 'P', 'S', $4, $5) RETURNING id::text AS id`,
      [erpId, `SKU-${key}`, `Produto ${key}`, JSON.stringify(snapshot), snapshotAt]
    );
    ids[key] = row.rows[0]!.id;
    await query(
      `INSERT INTO ai_enrichment_suggestions (product_id, suggested_name, status) VALUES ($1, $2, 'pending')`,
      [ids[key], `Nome ${key}`]
    );
    return ids[key];
  }

  async function productRow(key: string) {
    const rows = await query<{ archived_at: string | null; bling_sync_status: string | null; bling_sync_error: string | null }>(
      `SELECT archived_at, bling_sync_status, bling_sync_error FROM master_products WHERE id::text = $1`,
      [ids[key]]
    );
    return rows.rows[0]!;
  }

  async function suggestionStatus(key: string): Promise<string> {
    const rows = await query<{ status: string }>(
      `SELECT s.status FROM master_products mp JOIN ai_enrichment_suggestions s ON s.product_id = mp.id WHERE mp.erp_sku = $1`,
      [`SKU-${key}`]
    );
    return rows.rows[0]!.status;
  }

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
    setCleanupConnectorForTests(connector);
    for (const role of ['admin', 'operator'] as const) {
      const email = `broken-${role}@test.local`;
      await createUser({ email, name: role, password: 'Test-broken!2026', roles: [role], mustChangePassword: false });
      const login = await request(app).post('/auth/login').send({ email, password: 'Test-broken!2026' });
      const header = login.headers['set-cookie'];
      cookies.set(role, (Array.isArray(header) ? header[0] : header) ?? '');
    }

    await product('V', '1001', { formato: 'V', variacoes: [] });
    await product('E', '1002', { formato: 'E', estrutura: { componentes: [] } });
    await product('OK', '1003', { formato: 'V', variacoes: [{ id: 1 }] });
    // Snapshot com variações, mas o Bling recusou as variações DEPOIS do snapshot.
    await product('REJ', '1004', { formato: 'V', variacoes: [{ id: 2 }] }, '2026-12-10T00:00:00Z');
    await product('NEW', '1005', { formato: 'S' });
    await product('FIX', '1006', { formato: 'V', variacoes: [] });
    await product('ERR', '1007', { formato: 'V', variacoes: [] });
    const batch = await query<{ id: string }>(
      `INSERT INTO ai_approval_batches (status, total, processed, failed) VALUES ('done', 1, 1, 1) RETURNING id::text AS id`
    );
    const rejected = await query<{ id: string }>(`SELECT id::text AS id FROM ai_enrichment_suggestions WHERE product_id = $1`, [ids.REJ]);
    await query(
      `INSERT INTO ai_approval_batch_items (batch_id, suggestion_id, status, error, processed_at)
       VALUES ($1, $2, 'failed', 'Não é possível salvar, uma ou mais variações possuem erros', '2026-12-15T12:00:00Z')`,
      [batch.rows[0]!.id, rejected.rows[0]!.id]
    );
  });

  beforeEach(() => {
    invalidateBrokenFormatCache();
    calls.length = 0;
  });

  afterAll(async () => {
    setCleanupConnectorForTests(null);
    if (pool) await pool.end();
    setPool(null);
  });

  it('lista os quebrados com motivo, contadores, sugestão bloqueada e link do Bling', async () => {
    const res = await request(app).get('/api/admin/catalog/broken-format-products?pageSize=100').set('Cookie', cookies.get('operator')!);
    expect(res.status).toBe(200);
    expect(res.body.total).toBe(5);
    expect(res.body.pageSize).toBe(100);
    expect(res.body.counts).toEqual({ V_sem_variacoes: 3, E_sem_componentes: 1, variacoes_com_erro: 1, erro_erp: 0, total: 5 });
    const byErp = Object.fromEntries(res.body.items.map((item: { erpId: string }) => [item.erpId, item]));
    expect(Object.keys(byErp).sort()).toEqual(['1001', '1002', '1004', '1006', '1007']);
    expect(byErp['1004']).toMatchObject({ reason: 'variacoes_com_erro', blingStatus: 'active', pendingSuggestions: 1 });
    expect(byErp['1001'].suggestionId).toBeTruthy();
    expect(byErp['1001'].blingUrl).toBe('https://www.bling.com.br/produtos.php#edit/1001');
  });

  it('Aprovação IA: quebrados saem da lista, dos contadores e do "aprovar todos"; link com o total', async () => {
    const res = await request(app).get('/api/admin/ai/suggestions?status=pending&tab=name').set('Cookie', cookies.get('admin')!);
    expect(res.status).toBe(200);
    expect(res.body.items.map((item: { erp_id: string }) => item.erp_id).sort()).toEqual(['1003', '1005']);
    expect(res.body.total).toBe(2);
    expect(res.body.counts.name).toBe(2);
    expect(res.body.brokenFormat).toBe(5);
  });

  it('excluir em lote: 2xx → excluído; 4xx (pedido/NF) → inativa (fallback); sugestões resolvidas', async () => {
    deleteStatus.set('1002', 409);
    const res = await request(app)
      .post('/api/admin/catalog/broken-format/delete-batch')
      .set('Cookie', cookies.get('admin')!)
      .send({ ids: [ids.V, ids.E] });
    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({ queued: 2, skipped: 0 });
    expect(calls).toEqual(['DELETE 1001', 'DELETE 1002', 'INATIVAR 1002']);

    expect(await productRow('V')).toMatchObject({ bling_sync_status: 'deleted' });
    expect((await productRow('V')).archived_at).toBeTruthy();
    expect(await productRow('E')).toMatchObject({ bling_sync_status: 'inactivated' });
    expect(await suggestionStatus('V')).toBe('resolved_by_delete');
    expect(await suggestionStatus('E')).toBe('resolved_by_inactivate');

    const status = await request(app)
      .get(`/api/admin/catalog/broken-format/status?batchId=${res.body.batchId}`)
      .set('Cookie', cookies.get('admin')!);
    expect(status.body).toMatchObject({ running: false, total: 2, processed: 2, deleted: 1, inactivated: 1, failed: 0 });

    // Linhas seguem visíveis com o resultado; os contadores só contam os ativos.
    const list = await request(app).get('/api/admin/catalog/broken-format-products').set('Cookie', cookies.get('admin')!);
    const statuses = Object.fromEntries(list.body.items.map((item: { erpId: string; blingStatus: string }) => [item.erpId, item.blingStatus]));
    expect(statuses).toMatchObject({ 1001: 'deleted', 1002: 'inactivated' });
    expect(list.body.counts.total).toBe(3);
  });

  it('idempotente: produto já arquivado não gera nova chamada ao Bling', async () => {
    const res = await request(app)
      .post('/api/admin/catalog/broken-format/delete-batch')
      .set('Cookie', cookies.get('admin')!)
      .send({ ids: [ids.V] });
    expect(res.body).toMatchObject({ queued: 0, skipped: 1 });
    expect(calls).toEqual([]);
  });

  it('inativar em lote; falha do Bling marca erro sem arquivar; 5xx na exclusão não faz fallback', async () => {
    inactivateFails.add('1007');
    const res = await request(app)
      .post('/api/admin/catalog/broken-format/inactivate-batch')
      .set('Cookie', cookies.get('admin')!)
      .send({ ids: [ids.REJ, ids.ERR] });
    expect(res.status).toBe(202);
    expect(calls).toEqual(['INATIVAR 1004', 'INATIVAR 1007']);
    expect(await productRow('REJ')).toMatchObject({ bling_sync_status: 'inactivated' });
    expect(await suggestionStatus('REJ')).toBe('resolved_by_inactivate');
    const failed = await productRow('ERR');
    expect(failed).toMatchObject({ bling_sync_status: 'error', bling_sync_error: 'Bling recusou a situação', archived_at: null });
    expect(await suggestionStatus('ERR')).toBe('pending');
    const status = await request(app).get('/api/admin/catalog/broken-format/status').set('Cookie', cookies.get('admin')!);
    expect(status.body).toMatchObject({ inactivated: 1, failed: 1 });
    expect(status.body.errors[0]).toMatchObject({ sku: 'SKU-ERR', error: 'Bling recusou a situação' });

    calls.length = 0;
    deleteStatus.set('1007', 503);
    await request(app).post('/api/admin/catalog/broken-format/delete-batch').set('Cookie', cookies.get('admin')!).send({ ids: [ids.ERR] });
    expect(calls).toEqual(['DELETE 1007']);
    expect((await productRow('ERR')).archived_at).toBeNull();
    const list = await request(app).get('/api/admin/catalog/broken-format-products').set('Cookie', cookies.get('admin')!);
    const row = list.body.items.find((item: { erpId: string }) => item.erpId === '1007');
    expect(row).toMatchObject({ blingStatus: 'error' });
    expect(row.blingError).toContain('HTTP 503');
  });

  it('auto-desbloqueio: sync traz o cadastro corrigido → sai da aba e a sugestão volta à Aprovação IA', async () => {
    await query(
      `UPDATE master_products SET last_bling_snapshot = $2, erp_snapshot_at = now() WHERE id = $1`,
      [ids.FIX, JSON.stringify({ formato: 'V', variacoes: [{ id: 9 }] })]
    );
    invalidateBrokenFormatCache();
    const list = await request(app).get('/api/admin/catalog/broken-format-products').set('Cookie', cookies.get('admin')!);
    expect(list.body.items.some((item: { erpId: string }) => item.erpId === '1006')).toBe(false);
    const approval = await request(app).get('/api/admin/ai/suggestions?status=pending&tab=name').set('Cookie', cookies.get('admin')!);
    expect(approval.body.items.map((item: { erp_id: string }) => item.erp_id)).toContain('1006');
  });

  it('só admin executa; payload inválido é 400', async () => {
    expect((await request(app).post('/api/admin/catalog/broken-format/delete-batch').set('Cookie', cookies.get('operator')!).send({ ids: [ids.OK] })).status).toBe(403);
    expect((await request(app).post('/api/admin/catalog/broken-format/inactivate-batch').set('Cookie', cookies.get('admin')!).send({ ids: [] })).status).toBe(400);
    expect(calls).toEqual([]);
  });
});
