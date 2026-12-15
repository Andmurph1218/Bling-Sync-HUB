import type { MigrationBuilder } from 'node-pg-migrate';

/**
 * Lotes de envio de SEO para a Nuvemshop (tab 'seo_nuvemshop') reutilizam
 * ai_approval_batches/_items. Um item pode terminar 'skipped' (tudo já
 * preenchido na Nuvemshop, nenhum PUT) — precisa de contador próprio — e
 * `detail` guarda quais campos foram enviados ou mantidos.
 */
export const UP_SQL = `
ALTER TABLE ai_approval_batches
  ADD COLUMN IF NOT EXISTS skipped integer NOT NULL DEFAULT 0;

ALTER TABLE ai_approval_batch_items
  ADD COLUMN IF NOT EXISTS detail text;
`;

export const DOWN_SQL = `
ALTER TABLE ai_approval_batch_items DROP COLUMN IF EXISTS detail;
ALTER TABLE ai_approval_batches DROP COLUMN IF EXISTS skipped;
`;

export const shorthands = {};

export function up(pgm: MigrationBuilder): void {
  pgm.sql(UP_SQL);
}

export function down(pgm: MigrationBuilder): void {
  pgm.sql(DOWN_SQL);
}
