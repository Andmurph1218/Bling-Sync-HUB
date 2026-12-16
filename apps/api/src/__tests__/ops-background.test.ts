import { newDb, DataType } from 'pg-mem';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DbPoolLike, query, setPool } from '../db/pool.js';
import { runAllMigrationsUp } from '../db/migrator.js';
import { collectOpsBackground } from '../queues/ops-background.js';

describe('ops background: filas + batches + crons + sync', () => {
  let pool: DbPoolLike;

  beforeAll(async () => {
    const mem = newDb();
    mem.public.registerFunction({ name: 'gen_random_uuid', returns: DataType.uuid, impure: true, implementation: () => crypto.randomUUID() });
    mem.public.registerFunction({ name: 'trim', args: [DataType.text], returns: DataType.text, implementation: (v: string) => v?.trim() ?? '' });
    mem.public.registerFunction({ name: 'length', args: [DataType.text], returns: DataType.integer, implementation: (v: string) => v?.length ?? 0 });
    mem.public.registerFunction({ name: 'lower', args: [DataType.text], returns: DataType.text, implementation: (v: string) => v?.toLowerCase() ?? '' });
    const adapter = mem.adapters.createPg();
    pool = new adapter.Pool() as unknown as DbPoolLike;
    setPool(pool);
    await runAllMigrationsUp({ stripPartitionClauseForMemDb: true });
  });

  afterAll(async () => {
    setPool(null);
    if (pool) await pool.end();
  });

  it('consolida filas com contagens completas, batches, crons e sync', async () => {
    await query(
      `INSERT INTO ai_approval_batches (tab, status, total, processed, succeeded, failed)
       VALUES ('resend_short', 'running', 100, 40, 38, 2),
              ('fiscal', 'done', 10, 10, 10, 0)`,
      []
    );
    await query(
      `INSERT INTO broken_format_batches (action, status, total, processed, deleted, inactivated, failed)
       VALUES ('inactivate', 'done', 5, 5, 0, 5, 0)`,
      []
    );
    await query(`UPDATE sync_status SET status = 'processing', total = 12, processed = 4, page = 5, last_completed_page = 4 WHERE id = 1`, []);

    const jobs = [
      { id: 'j1', name: 'approve', processedOn: 1000, finishedOn: 2000, getState: async () => 'completed' },
      { id: 'j2', name: 'approve', processedOn: 1000, finishedOn: 1400, getState: async () => 'completed' },
      { id: 'j3', name: 'approve', failedReason: 'Bling 422: variação inválida', getState: async () => 'failed' },
    ];
    const probes = new Map<string, any>();
    for (const name of ['erp-sync-queue', 'enrichment-queue', 'publish-marketplace', 'catalog-import', 'catalog-batch', 'ai-enrichment-queue', 'ai-approval-queue', 'erp-cleanup-queue']) {
      probes.set(name, {
        getJobCounts: async () => ({ waiting: 3, active: 1, delayed: 2, failed: name === 'ai-approval-queue' ? 4 : 0, completed: 90 }),
        getJobs: async () => jobs,
        getRepeatableJobs: async () => [],
      });
    }

    const snapshot = await collectOpsBackground({ probes });

    expect(snapshot.queues).toHaveLength(8);
    const approval = snapshot.queues.find((q) => q.queue === 'ai-approval-queue');
    expect(approval).toMatchObject({ waiting: 3, active: 1, delayed: 2, failed: 4, completed: 90 });
    expect(approval?.jobs).toHaveLength(3);
    expect(approval?.jobs[2].failedReason).toContain('Bling 422');

    expect(snapshot.runningBatches.map((b) => b.id)).toHaveLength(1);
    expect(snapshot.runningBatches[0].label).toContain('Reenvio de descrição curta');
    expect(snapshot.recentBatches).toHaveLength(2);
    expect(snapshot.recentBatches.some((b) => b.label.includes('Inativação no Bling'))).toBe(true);

    const autoEnrich = snapshot.crons.find((c) => c.id === 'auto-enrich');
    expect(autoEnrich).toBeDefined();
    expect(snapshot.crons.map((c) => c.id).sort()).toEqual(['auto-enrich', 'dedup', 'enrich-useful', 'reconcile']);
    const enrichUseful = snapshot.crons.find((c) => c.id === 'enrich-useful');
    expect(enrichUseful?.enabled).toBe(false);
    expect(enrichUseful?.disabledReason).toBe('Nenhum produto útil pendente');

    expect(snapshot.sync?.status).toBe('processing');
    expect(snapshot.sync?.lastCompletedPage).toBe(4);

    // 4 falhos na fila de aprovação + 2 falhos no lote em andamento.
    expect(snapshot.failedTotal).toBe(6);
    expect(snapshot.aiBatchSize).toBeGreaterThanOrEqual(0);
  });
});
