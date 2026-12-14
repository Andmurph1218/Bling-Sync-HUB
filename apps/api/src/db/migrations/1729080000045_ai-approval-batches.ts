import type { MigrationBuilder } from 'node-pg-migrate';

/**
 * Aprovação de sugestões de IA em massa: cada lote enfileirado pelo operador
 * vira uma linha em ai_approval_batches e um item por sugestão em
 * ai_approval_batch_items — o progresso sobrevive a reload/restart e os PATCHes
 * no Bling saem um a um via ai-approval-queue (3 req/s, mesma cota das leituras).
 */
export const UP_SQL = `
CREATE TABLE ai_approval_batches (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  status      text NOT NULL DEFAULT 'running',
  tab         text,
  total       integer NOT NULL DEFAULT 0,
  processed   integer NOT NULL DEFAULT 0,
  succeeded   integer NOT NULL DEFAULT 0,
  failed      integer NOT NULL DEFAULT 0,
  created_by  uuid,
  created_at  timestamptz NOT NULL DEFAULT now(),
  finished_at timestamptz
);

CREATE TABLE ai_approval_batch_items (
  batch_id      uuid NOT NULL REFERENCES ai_approval_batches(id) ON DELETE CASCADE,
  suggestion_id uuid NOT NULL,
  status        text NOT NULL DEFAULT 'queued',
  error         text,
  processed_at  timestamptz,
  PRIMARY KEY (batch_id, suggestion_id)
);

CREATE INDEX idx_ai_approval_items_suggestion
  ON ai_approval_batch_items (suggestion_id)
  WHERE status = 'queued';

CREATE INDEX idx_ai_approval_batches_running
  ON ai_approval_batches (created_at DESC)
  WHERE status = 'running';
`;

export const DOWN_SQL = `
DROP TABLE IF EXISTS ai_approval_batch_items;
DROP TABLE IF EXISTS ai_approval_batches;
`;

export const shorthands = {};

export function up(pgm: MigrationBuilder): void {
  pgm.sql(UP_SQL);
}

export function down(pgm: MigrationBuilder): void {
  pgm.sql(DOWN_SQL);
}
