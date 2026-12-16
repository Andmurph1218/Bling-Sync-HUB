import { query } from './pool.js';
import * as m001 from './migrations/1729080000001_identity-and-controls.js';
import * as m002 from './migrations/1729080000002_products-variants-and-axes.js';
import * as m003 from './migrations/1729080000003_platform-links-and-matching.js';
import * as m004 from './migrations/1729080000004_fiscal-overrides-and-archives.js';
import * as m005 from './migrations/1729080000005_enrichment-staging-and-categories.js';
import * as m006 from './migrations/1729080000006_images-and-queues.js';
import * as m007 from './migrations/1729080000007_push-jobs-and-windows.js';
import * as m008 from './migrations/1729080000008_webhooks-watermarks-and-sync-logs.js';
import * as m009 from './migrations/1729080000009_readiness-scores-and-history.js';
import * as m010 from './migrations/1729080000010_dlm-policies-and-runs.js';
import * as m011 from './migrations/1729080000011_indexes.js';
import * as m012 from './migrations/1729080000012_partitions-and-seeds.js';
import * as m013 from './migrations/1729080000013_empty-sku-handling.js';
import * as m014 from './migrations/1729080000014_must-change-password.js';
import * as m015 from './migrations/1729080000015_catalog-v2.js';
import * as m016 from './migrations/1729080000016_catalog-list-indexes.js';
import * as m017 from './migrations/1729080000017_publish-queue.js';
import * as m018 from './migrations/1729080000018_channel-app-credentials.js';
import * as m019 from './migrations/1729080000019_channel-listing-links.js';
import * as m020 from './migrations/1729080000020_integration-catalog.js';
import * as m021 from './migrations/1729080000021_ops-cache-and-jobs.js';
import * as m022 from './migrations/1729080000022_problem-dismissals.js';
import * as m023 from './migrations/1729080000023_viewer-role.js';
import * as m024 from './migrations/1729080000024_import-job-progress.js';
import * as m025 from './migrations/1729080000025_governance.js';
import * as m026 from './migrations/1729080000026_erp-identity.js';
import * as m027 from './migrations/1729080000027_sync-status.js';
import * as m028 from './migrations/1729080000028_duplicate-alerts.js';
import * as m029 from './migrations/1729080000029_marketplace-reconciliation.js';
import * as m030 from './migrations/1729080000030_stock-split.js';
import * as m031 from './migrations/1729080000031_pending-review.js';
import * as m032 from './migrations/1729080000032_dead-letters.js';
import * as m033 from './migrations/1729080000033_snapshot-upsert.js';
import * as m034 from './migrations/1729080000034_image-queue-erp-source.js';
import * as m035 from './migrations/1729080000035_publish-queue-open-unique.js';
import * as m036 from './migrations/1729080000036_catalog-sort-indexes.js';
import * as m037 from './migrations/1729080000037_erp-category-mappings.js';
import * as m038 from './migrations/1729080000038_erp-read-efficiency.js';
import * as m039 from './migrations/1729080000039_catalog-filter-indexes.js';
import * as m040 from './migrations/1729080000040_ai-enrichment-suggestions.js';
import * as m041 from './migrations/1729080000041_catalog-saneamento.js';
import * as m042 from './migrations/1729080000042_dead-letters-dismissed.js';
import * as m043 from './migrations/1729080000043_pilot-runs.js';
import * as m044 from './migrations/1729080000044_ai-suggestion-fields.js';
import * as m045 from './migrations/1729080000045_ai-approval-batches.js';
import * as m046 from './migrations/1729080000046_ai-suggestion-bling-sync.js';
import * as m047 from './migrations/1729080000047_ai-resend-rejected-local.js';
import * as m048 from './migrations/1729080000048_seo-push-batches.js';
import * as m049 from './migrations/1729080000049_seo-overwrite-log.js';
import * as m050 from './migrations/1729080000050_ai-short-description.js';
import * as m051 from './migrations/1729080000051_ai-seo-title.js';
import * as m052 from './migrations/1729080000052_broken-format-cleanup.js';
import * as m053 from './migrations/1729080000053_blocked-suggestions.js';
import * as m054 from './migrations/1729080000054_admin-audit-log.js';

export interface MigrationStep {
  id: number;
  name: string;
  upSql: string;
  downSql: string;
}

export const ALL_MIGRATIONS: MigrationStep[] = [
  { id: 1, name: '1729080000001_identity-and-controls', upSql: m001.UP_SQL, downSql: m001.DOWN_SQL },
  { id: 2, name: '1729080000002_products-variants-and-axes', upSql: m002.UP_SQL, downSql: m002.DOWN_SQL },
  { id: 3, name: '1729080000003_platform-links-and-matching', upSql: m003.UP_SQL, downSql: m003.DOWN_SQL },
  { id: 4, name: '1729080000004_fiscal-overrides-and-archives', upSql: m004.UP_SQL, downSql: m004.DOWN_SQL },
  { id: 5, name: '1729080000005_enrichment-staging-and-categories', upSql: m005.UP_SQL, downSql: m005.DOWN_SQL },
  { id: 6, name: '1729080000006_images-and-queues', upSql: m006.UP_SQL, downSql: m006.DOWN_SQL },
  { id: 7, name: '1729080000007_push-jobs-and-windows', upSql: m007.UP_SQL, downSql: m007.DOWN_SQL },
  { id: 8, name: '1729080000008_webhooks-watermarks-and-sync-logs', upSql: m008.UP_SQL, downSql: m008.DOWN_SQL },
  { id: 9, name: '1729080000009_readiness-scores-and-history', upSql: m009.UP_SQL, downSql: m009.DOWN_SQL },
  { id: 10, name: '1729080000010_dlm-policies-and-runs', upSql: m010.UP_SQL, downSql: m010.DOWN_SQL },
  { id: 11, name: '1729080000011_indexes', upSql: m011.UP_SQL, downSql: m011.DOWN_SQL },
  { id: 12, name: '1729080000012_partitions-and-seeds', upSql: m012.SEEDS_UP_SQL, downSql: m012.SEEDS_DOWN_SQL },
  { id: 13, name: '1729080000013_empty-sku-handling', upSql: m013.UP_SQL, downSql: m013.DOWN_SQL },
  { id: 14, name: '1729080000014_must-change-password', upSql: m014.UP_SQL, downSql: m014.DOWN_SQL },
  { id: 15, name: '1729080000015_catalog-v2', upSql: m015.UP_SQL, downSql: m015.DOWN_SQL },
  { id: 16, name: '1729080000016_catalog-list-indexes', upSql: m016.UP_SQL, downSql: m016.DOWN_SQL },
  { id: 17, name: '1729080000017_publish-queue', upSql: m017.UP_SQL, downSql: m017.DOWN_SQL },
  { id: 18, name: '1729080000018_channel-app-credentials', upSql: m018.UP_SQL, downSql: m018.DOWN_SQL },
  { id: 19, name: '1729080000019_channel-listing-links', upSql: m019.UP_SQL, downSql: m019.DOWN_SQL },
  { id: 20, name: '1729080000020_integration-catalog', upSql: m020.UP_SQL, downSql: m020.DOWN_SQL },
  { id: 21, name: '1729080000021_ops-cache-and-jobs', upSql: m021.UP_SQL, downSql: m021.DOWN_SQL },
  { id: 22, name: '1729080000022_problem-dismissals', upSql: m022.UP_SQL, downSql: m022.DOWN_SQL },
  { id: 23, name: '1729080000023_viewer-role', upSql: m023.UP_SQL, downSql: m023.DOWN_SQL },
  { id: 24, name: '1729080000024_import-job-progress', upSql: m024.UP_SQL, downSql: m024.DOWN_SQL },
  { id: 25, name: '1729080000025_governance', upSql: m025.UP_SQL, downSql: m025.DOWN_SQL },
  { id: 26, name: '1729080000026_erp-identity', upSql: m026.UP_SQL, downSql: m026.DOWN_SQL },
  { id: 27, name: '1729080000027_sync-status', upSql: m027.UP_SQL, downSql: m027.DOWN_SQL },
  { id: 28, name: '1729080000028_duplicate-alerts', upSql: m028.UP_SQL, downSql: m028.DOWN_SQL },
  { id: 29, name: '1729080000029_marketplace-reconciliation', upSql: m029.UP_SQL, downSql: m029.DOWN_SQL },
  { id: 30, name: '1729080000030_stock-split', upSql: m030.UP_SQL, downSql: m030.DOWN_SQL },
  { id: 31, name: '1729080000031_pending-review', upSql: m031.UP_SQL, downSql: m031.DOWN_SQL },
  { id: 32, name: '1729080000032_dead-letters', upSql: m032.UP_SQL, downSql: m032.DOWN_SQL },
  { id: 33, name: '1729080000033_snapshot-upsert', upSql: m033.UP_SQL, downSql: m033.DOWN_SQL },
  { id: 34, name: '1729080000034_image-queue-erp-source', upSql: m034.UP_SQL, downSql: m034.DOWN_SQL },
  { id: 35, name: '1729080000035_publish-queue-open-unique', upSql: m035.UP_SQL, downSql: m035.DOWN_SQL },
  { id: 36, name: '1729080000036_catalog-sort-indexes', upSql: m036.UP_SQL, downSql: m036.DOWN_SQL },
  { id: 37, name: '1729080000037_erp-category-mappings', upSql: m037.UP_SQL, downSql: m037.DOWN_SQL },
  { id: 38, name: '1729080000038_erp-read-efficiency', upSql: m038.UP_SQL, downSql: m038.DOWN_SQL },
  { id: 39, name: '1729080000039_catalog-filter-indexes', upSql: m039.UP_SQL, downSql: m039.DOWN_SQL },
  { id: 40, name: '1729080000040_ai-enrichment-suggestions', upSql: m040.UP_SQL, downSql: m040.DOWN_SQL },
  { id: 41, name: '1729080000041_catalog-saneamento', upSql: m041.UP_SQL, downSql: m041.DOWN_SQL },
  { id: 42, name: '1729080000042_dead-letters-dismissed', upSql: m042.UP_SQL, downSql: m042.DOWN_SQL },
  { id: 43, name: '1729080000043_pilot-runs', upSql: m043.UP_SQL, downSql: m043.DOWN_SQL },
  { id: 44, name: '1729080000044_ai-suggestion-fields', upSql: m044.UP_SQL, downSql: m044.DOWN_SQL },
  { id: 45, name: '1729080000045_ai-approval-batches', upSql: m045.UP_SQL, downSql: m045.DOWN_SQL },
  { id: 46, name: '1729080000046_ai-suggestion-bling-sync', upSql: m046.UP_SQL, downSql: m046.DOWN_SQL },
  { id: 47, name: '1729080000047_ai-resend-rejected-local', upSql: m047.UP_SQL, downSql: m047.DOWN_SQL },
  { id: 48, name: '1729080000048_seo-push-batches', upSql: m048.UP_SQL, downSql: m048.DOWN_SQL },
  { id: 49, name: '1729080000049_seo-overwrite-log', upSql: m049.UP_SQL, downSql: m049.DOWN_SQL },
  { id: 50, name: '1729080000050_ai-short-description', upSql: m050.UP_SQL, downSql: m050.DOWN_SQL },
  { id: 51, name: '1729080000051_ai-seo-title', upSql: m051.UP_SQL, downSql: m051.DOWN_SQL },
  { id: 52, name: '1729080000052_broken-format-cleanup', upSql: m052.UP_SQL, downSql: m052.DOWN_SQL },
  { id: 53, name: '1729080000053_blocked-suggestions', upSql: m053.UP_SQL, downSql: m053.DOWN_SQL },
  { id: 54, name: '1729080000054_admin-audit-log', upSql: m054.UP_SQL, downSql: m054.DOWN_SQL },
];

/**
 * Executa as 12 migrations (up) em ordem.
 * Quando stripPartitionClauseForMemDb = true (apenas em testes pg-mem), remove a cláusula
 * declarativa PARTITION BY RANGE (created_at) que o parser do pg-mem não suporta, mantendo
 * intacta a chave primária composta PRIMARY KEY (created_at, id) exigida pelo PostgreSQL 16.
 */
async function ensureMigrationsTable(): Promise<void> {
  const existing = await query<{ table_name: string }>(
    `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'pgmigrations'`
  );
  if (existing.rowCount && existing.rowCount > 0) {
    return;
  }
  await query(`
    CREATE TABLE pgmigrations (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      name varchar(255) NOT NULL UNIQUE,
      run_on timestamptz NOT NULL DEFAULT now()
    );
  `);
}

export async function runAllMigrationsUp(options?: {
  stripPartitionClauseForMemDb?: boolean;
}): Promise<string[]> {
  await ensureMigrationsTable();

  const applied: string[] = [];
  for (const mig of ALL_MIGRATIONS) {
    const exists = await query<{ name: string }>(
      `SELECT name FROM pgmigrations WHERE name = $1`,
      [mig.name]
    );
    if (exists.rowCount && exists.rowCount > 0) {
      continue;
    }

    const sqlToRun = options?.stripPartitionClauseForMemDb
      ? mig.upSql
          .replace(/\)\s*PARTITION BY RANGE\s*\(created_at\);/g, ');')
          .replace(
            /CHECK\s*\(\s*kit_variant_id\s+IS\s+DISTINCT\s+FROM\s+component_variant_id\s*\)/gi,
            'CHECK (component_variant_id IS NULL OR kit_variant_id <> component_variant_id)'
          )
          .replace(/-- mem-skip-start[\s\S]*?-- mem-skip-end/g, '')
      : mig.upSql;

    // Migration só de índice pode ficar vazia depois do strip: pg-mem não recebe nada.
    if (sqlToRun.trim()) await query(sqlToRun);
    if (mig.id === 1 && !options?.stripPartitionClauseForMemDb) {
      await query(`
        CREATE OR REPLACE FUNCTION forbid_control_changes_mutation()
        RETURNS trigger AS $$
        BEGIN
          RAISE EXCEPTION 'control_changes is append-only: UPDATE and DELETE are forbidden';
        END;
        $$ LANGUAGE plpgsql;

        DROP TRIGGER IF EXISTS trg_control_changes_immutable ON control_changes;
        CREATE TRIGGER trg_control_changes_immutable
          BEFORE UPDATE OR DELETE ON control_changes
          FOR EACH ROW EXECUTE FUNCTION forbid_control_changes_mutation();
      `);
    }
    if (mig.id === 4 && !options?.stripPartitionClauseForMemDb) {
      await query(`
        CREATE OR REPLACE FUNCTION forbid_fiscal_archive_mutation()
        RETURNS trigger AS $$
        BEGIN
          RAISE EXCEPTION 'Tabelas de auditoria e arquivo fiscal são imutáveis: UPDATE e DELETE proibidos';
        END;
        $$ LANGUAGE plpgsql;

        DROP TRIGGER IF EXISTS trg_ncm_audit_immutable ON ncm_audit_log;
        CREATE TRIGGER trg_ncm_audit_immutable
          BEFORE UPDATE OR DELETE ON ncm_audit_log
          FOR EACH ROW EXECUTE FUNCTION forbid_fiscal_archive_mutation();

        DROP TRIGGER IF EXISTS trg_ncm_archive_immutable ON ncm_audit_log_archive;
        CREATE TRIGGER trg_ncm_archive_immutable
          BEFORE UPDATE OR DELETE ON ncm_audit_log_archive
          FOR EACH ROW EXECUTE FUNCTION forbid_fiscal_archive_mutation();

        DROP TRIGGER IF EXISTS trg_ean_archive_immutable ON ean_validation_history_archive;
        CREATE TRIGGER trg_ean_archive_immutable
          BEFORE UPDATE OR DELETE ON ean_validation_history_archive
          FOR EACH ROW EXECUTE FUNCTION forbid_fiscal_archive_mutation();

        DROP TRIGGER IF EXISTS trg_divergence_archive_immutable ON divergence_alerts_archive;
        CREATE TRIGGER trg_divergence_archive_immutable
          BEFORE UPDATE OR DELETE ON divergence_alerts_archive
          FOR EACH ROW EXECUTE FUNCTION forbid_fiscal_archive_mutation();
      `);
    }
    if (mig.id === 12 && !options?.stripPartitionClauseForMemDb) {
      const { upSql } = m012.buildMonthlyPartitionsSql(new Date());
      await query(upSql);
    }

    await query(`INSERT INTO pgmigrations (name) VALUES ($1)`, [mig.name]);
    applied.push(mig.name);
  }

  return applied;
}

export async function runAllMigrationsDown(options?: {
  stripPartitionClauseForMemDb?: boolean;
}): Promise<string[]> {
  const reverted: string[] = [];
  const reversed = [...ALL_MIGRATIONS].reverse();

  for (const mig of reversed) {
    const exists = await query<{ name: string }>(
      `SELECT name FROM pgmigrations WHERE name = $1`,
      [mig.name]
    );
    if (!exists.rowCount || exists.rowCount === 0) {
      continue;
    }

    if (mig.id === 12 && !options?.stripPartitionClauseForMemDb) {
      const { downSql } = m012.buildMonthlyPartitionsSql();
      await query(downSql);
    }
    const downSql = options?.stripPartitionClauseForMemDb
      ? mig.downSql.replace(/-- mem-skip-start[\s\S]*?-- mem-skip-end/g, '')
      : mig.downSql;
    if (downSql.trim()) await query(downSql);
    await query(`DELETE FROM pgmigrations WHERE name = $1`, [mig.name]);
    reverted.push(mig.name);
  }

  return reverted;
}
