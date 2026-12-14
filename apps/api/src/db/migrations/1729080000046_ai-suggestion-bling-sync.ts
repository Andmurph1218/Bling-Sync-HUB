import type { MigrationBuilder } from 'node-pg-migrate';

/**
 * Até a correção do PATCH, a descrição aprovada ia num campo que o Bling v3 não
 * tem (`descricao`) e era ignorada em silêncio; o HUB espelhava localmente como
 * se tivesse gravado. Esta migration só MARCA as aprovadas com descrição como
 * 'needs_resend' — a descrição/SEO local (única cópia do trabalho da IA) fica
 * intacta. O reenvio sai por POST /api/admin/ai/resend-descriptions.
 *
 * bling_sync_status: NULL (normal) | 'needs_resend' | 'resent'.
 */
export const UP_SQL = `
ALTER TABLE ai_enrichment_suggestions
  ADD COLUMN IF NOT EXISTS bling_sync_status text,
  ADD COLUMN IF NOT EXISTS bling_synced_at   timestamptz;

CREATE INDEX IF NOT EXISTS ai_enrichment_suggestions_needs_resend
  ON ai_enrichment_suggestions (product_id)
  WHERE bling_sync_status = 'needs_resend';

UPDATE ai_enrichment_suggestions
SET bling_sync_status = 'needs_resend'
WHERE status = 'approved'
  AND suggested_description IS NOT NULL
  AND trim(suggested_description) <> ''
  AND bling_sync_status IS NULL;
`;

export const DOWN_SQL = `
DROP INDEX IF EXISTS ai_enrichment_suggestions_needs_resend;
ALTER TABLE ai_enrichment_suggestions
  DROP COLUMN IF EXISTS bling_synced_at,
  DROP COLUMN IF EXISTS bling_sync_status;
`;

export const shorthands = {};

export function up(pgm: MigrationBuilder): void {
  pgm.sql(UP_SQL);
}

export function down(pgm: MigrationBuilder): void {
  pgm.sql(DOWN_SQL);
}
