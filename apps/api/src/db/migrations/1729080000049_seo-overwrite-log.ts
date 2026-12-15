import type { MigrationBuilder } from 'node-pg-migrate';

/**
 * Backup do SEO sobrescrito na Nuvemshop: o valor anterior de cada campo é
 * gravado ANTES do PUT, permitindo rollback por lote.
 * - ai_approval_batch_items.enqueued_at: o lote de SEO entra na fila em blocos
 *   de 100; pausar o lote para de alimentar a fila (os já enfileirados terminam).
 * - ai_approval_batches.source_batch_id: lote de rollback aponta para o lote
 *   original.
 */
export const UP_SQL = `
CREATE TABLE IF NOT EXISTS seo_overwrite_log (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  batch_id       uuid NOT NULL,
  suggestion_id  uuid NOT NULL,
  product_id     uuid NOT NULL,
  listing_id     text NOT NULL,
  channel        text NOT NULL DEFAULT 'nuvemshop',
  field          text NOT NULL,
  previous_value jsonb,
  new_value      jsonb,
  overwritten_at timestamptz NOT NULL DEFAULT now(),
  rolled_back_at timestamptz,
  rollback_note  text
);

CREATE INDEX IF NOT EXISTS seo_overwrite_log_batch
  ON seo_overwrite_log (batch_id);

ALTER TABLE ai_approval_batch_items
  ADD COLUMN IF NOT EXISTS enqueued_at timestamptz;

ALTER TABLE ai_approval_batches
  ADD COLUMN IF NOT EXISTS source_batch_id uuid;
`;

export const DOWN_SQL = `
ALTER TABLE ai_approval_batches DROP COLUMN IF EXISTS source_batch_id;
ALTER TABLE ai_approval_batch_items DROP COLUMN IF EXISTS enqueued_at;
DROP TABLE IF EXISTS seo_overwrite_log;
`;

export const shorthands = {};

export function up(pgm: MigrationBuilder): void {
  pgm.sql(UP_SQL);
}

export function down(pgm: MigrationBuilder): void {
  pgm.sql(DOWN_SQL);
}
