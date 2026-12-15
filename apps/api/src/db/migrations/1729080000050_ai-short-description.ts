import type { MigrationBuilder } from 'node-pg-migrate';

/**
 * Descrição curta (`descricaoCurta` do Bling, texto puro) ao lado da rica
 * (`descricaoComplementar`, HTML). `bling_short_sync_status` acompanha o
 * reenvio da curta para as sugestões já aprovadas:
 * NULL (pendente) | 'sent' (gravada no Bling) | 'kept' (o Bling já tinha curta —
 * nunca sobrescrita) | 'rejected_local' (formato quebrado no Bling).
 */
export const UP_SQL = `
ALTER TABLE ai_enrichment_suggestions
  ADD COLUMN IF NOT EXISTS suggested_short_description text,
  ADD COLUMN IF NOT EXISTS bling_short_sync_status text,
  ADD COLUMN IF NOT EXISTS bling_short_synced_at timestamptz;
`;

export const DOWN_SQL = `
ALTER TABLE ai_enrichment_suggestions
  DROP COLUMN IF EXISTS bling_short_synced_at,
  DROP COLUMN IF EXISTS bling_short_sync_status,
  DROP COLUMN IF EXISTS suggested_short_description;
`;

export const shorthands = {};

export function up(pgm: MigrationBuilder): void {
  pgm.sql(UP_SQL);
}

export function down(pgm: MigrationBuilder): void {
  pgm.sql(DOWN_SQL);
}
