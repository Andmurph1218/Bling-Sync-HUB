import type { MigrationBuilder } from 'node-pg-migrate';

/**
 * Cadastro quebrado no Bling (V sem variações, E sem componentes, variações
 * recusadas): aba própria com exclusão/inativação em massa.
 * - master_products.bling_sync_status: NULL | 'deleted' | 'inactivated' | 'error'
 *   (resultado da última ação do HUB no cadastro do ERP).
 * - Sugestões do produto excluído/inativado saem do contador:
 *   'resolved_by_delete' | 'resolved_by_inactivate'.
 * - Lotes próprios (broken_format_batches/_items), processados pela
 *   erp-cleanup-queue no limitador global do Bling.
 */
export const UP_SQL = `
ALTER TABLE master_products
  ADD COLUMN IF NOT EXISTS bling_sync_status text,
  ADD COLUMN IF NOT EXISTS bling_sync_error text,
  ADD COLUMN IF NOT EXISTS bling_sync_at timestamptz;

-- Postgres nomeia o CHECK inline como _status_check; o pg-mem (testes) como _constraint_1.
ALTER TABLE ai_enrichment_suggestions DROP CONSTRAINT IF EXISTS ai_enrichment_suggestions_status_check;
ALTER TABLE ai_enrichment_suggestions DROP CONSTRAINT IF EXISTS ai_enrichment_suggestions_constraint_1;
ALTER TABLE ai_enrichment_suggestions
  ADD CONSTRAINT ai_enrichment_suggestions_status_check
  CHECK (status IN ('pending', 'approved', 'rejected', 'resolved_by_delete', 'resolved_by_inactivate'));

CREATE TABLE IF NOT EXISTS broken_format_batches (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  action      text NOT NULL CHECK (action IN ('delete', 'inactivate')),
  status      text NOT NULL DEFAULT 'running',
  total       integer NOT NULL DEFAULT 0,
  processed   integer NOT NULL DEFAULT 0,
  deleted     integer NOT NULL DEFAULT 0,
  inactivated integer NOT NULL DEFAULT 0,
  failed      integer NOT NULL DEFAULT 0,
  skipped     integer NOT NULL DEFAULT 0,
  created_by  uuid,
  created_at  timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);

CREATE TABLE IF NOT EXISTS broken_format_batch_items (
  batch_id     uuid NOT NULL REFERENCES broken_format_batches(id) ON DELETE CASCADE,
  product_id   uuid NOT NULL,
  status       text NOT NULL DEFAULT 'queued',
  error        text,
  processed_at timestamptz,
  PRIMARY KEY (batch_id, product_id)
);
CREATE INDEX IF NOT EXISTS broken_format_batch_items_queued_idx
  ON broken_format_batch_items (batch_id) WHERE status = 'queued';
`;

export const DOWN_SQL = `
DROP TABLE IF EXISTS broken_format_batch_items;
DROP TABLE IF EXISTS broken_format_batches;
UPDATE ai_enrichment_suggestions SET status = 'rejected'
  WHERE status IN ('resolved_by_delete', 'resolved_by_inactivate');
ALTER TABLE ai_enrichment_suggestions DROP CONSTRAINT IF EXISTS ai_enrichment_suggestions_status_check;
ALTER TABLE ai_enrichment_suggestions
  ADD CONSTRAINT ai_enrichment_suggestions_status_check CHECK (status IN ('pending', 'approved', 'rejected'));
ALTER TABLE master_products
  DROP COLUMN IF EXISTS bling_sync_at,
  DROP COLUMN IF EXISTS bling_sync_error,
  DROP COLUMN IF EXISTS bling_sync_status;
`;

export const shorthands = {};

export function up(pgm: MigrationBuilder): void {
  pgm.sql(UP_SQL);
}

export function down(pgm: MigrationBuilder): void {
  pgm.sql(DOWN_SQL);
}
