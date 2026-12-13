import type { MigrationBuilder } from 'node-pg-migrate';

/**
 * Sugestões do enriquecimento por IA (Gemini). O worker só grava 'pending';
 * a escrita no ERP acontece depois, quando o operador aprova na UI.
 * O índice único parcial impede duas sugestões pendentes para o mesmo produto
 * (clique duplo no lote ou reenvio da fila).
 */
export const UP_SQL = `
CREATE TABLE IF NOT EXISTS ai_enrichment_suggestions (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id            uuid NOT NULL REFERENCES master_products(id) ON DELETE CASCADE,
  suggested_ncm         varchar(8),
  ncm_justification     text,
  suggested_description text,
  model                 text NOT NULL DEFAULT '',
  status                text NOT NULL DEFAULT 'pending'
                          CHECK (status IN ('pending', 'approved', 'rejected')),
  created_at            timestamptz NOT NULL DEFAULT now(),
  reviewed_at           timestamptz,
  reviewed_by           uuid REFERENCES users(id)
);

CREATE INDEX IF NOT EXISTS ai_enrichment_suggestions_status_created
  ON ai_enrichment_suggestions (status, created_at);

CREATE UNIQUE INDEX IF NOT EXISTS ai_enrichment_suggestions_pending_per_product
  ON ai_enrichment_suggestions (product_id)
  WHERE status = 'pending';
`;

export const DOWN_SQL = `
DROP TABLE IF EXISTS ai_enrichment_suggestions;
`;

export const shorthands = {};

export function up(pgm: MigrationBuilder): void {
  pgm.sql(UP_SQL);
}

export function down(pgm: MigrationBuilder): void {
  pgm.sql(DOWN_SQL);
}
