import type { MigrationBuilder } from 'node-pg-migrate';

/**
 * Sugestões `blocked`: o Bling recusou o PATCH de aprovação com 4xx (GTIN/EAN
 * inválido, tipo de produto inválido, código já cadastrado, CEST inválido…).
 * Sem correção no ERP, retentar só repete o mesmo erro — a sugestão sai de
 * `pending` (lista, contadores e "Aprovar todos") e o produto aparece na aba
 * Cadastro Quebrado no Bling com o motivo. `blocked_at` marca a tentativa;
 * quando o sync traz um snapshot novo (`erp_snapshot_at > blocked_at`), a
 * sugestão volta para `pending` sozinha.
 */
export const UP_SQL = `
ALTER TABLE ai_enrichment_suggestions DROP CONSTRAINT IF EXISTS ai_enrichment_suggestions_status_check;
ALTER TABLE ai_enrichment_suggestions DROP CONSTRAINT IF EXISTS ai_enrichment_suggestions_constraint_1;
ALTER TABLE ai_enrichment_suggestions
  ADD CONSTRAINT ai_enrichment_suggestions_status_check
  CHECK (status IN ('pending', 'approved', 'rejected', 'resolved_by_delete', 'resolved_by_inactivate', 'blocked'));

ALTER TABLE ai_enrichment_suggestions
  ADD COLUMN IF NOT EXISTS blocked_at timestamptz,
  ADD COLUMN IF NOT EXISTS blocked_reason text;

CREATE INDEX IF NOT EXISTS ai_enrichment_suggestions_blocked_idx
  ON ai_enrichment_suggestions (product_id) WHERE status = 'blocked';
`;

export const DOWN_SQL = `
UPDATE ai_enrichment_suggestions SET status = 'pending' WHERE status = 'blocked';
ALTER TABLE ai_enrichment_suggestions
  DROP COLUMN IF EXISTS blocked_reason,
  DROP COLUMN IF EXISTS blocked_at;
ALTER TABLE ai_enrichment_suggestions DROP CONSTRAINT IF EXISTS ai_enrichment_suggestions_status_check;
ALTER TABLE ai_enrichment_suggestions
  ADD CONSTRAINT ai_enrichment_suggestions_status_check
  CHECK (status IN ('pending', 'approved', 'rejected', 'resolved_by_delete', 'resolved_by_inactivate'));
`;

export const shorthands = {};

export function up(pgm: MigrationBuilder): void {
  pgm.sql(UP_SQL);
}

export function down(pgm: MigrationBuilder): void {
  pgm.sql(DOWN_SQL);
}
