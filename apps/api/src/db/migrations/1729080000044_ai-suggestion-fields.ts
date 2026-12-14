import type { MigrationBuilder } from 'node-pg-migrate';

/**
 * Campos extras do pipeline de IA: SEO (tags/meta/slug), nome padronizado e
 * atributos técnicos (peso, dimensões, marca, EAN). Tudo 'pending' até o
 * operador aprovar — nada vai ao Bling sem clique.
 */
export const UP_SQL = `
ALTER TABLE ai_enrichment_suggestions
  ADD COLUMN IF NOT EXISTS suggested_name             text,
  ADD COLUMN IF NOT EXISTS name_justification         text,
  ADD COLUMN IF NOT EXISTS suggested_tags             jsonb,
  ADD COLUMN IF NOT EXISTS suggested_meta_description text,
  ADD COLUMN IF NOT EXISTS suggested_slug             text,
  ADD COLUMN IF NOT EXISTS suggested_weight           integer,
  ADD COLUMN IF NOT EXISTS suggested_dimensions       text,
  ADD COLUMN IF NOT EXISTS suggested_brand            text,
  ADD COLUMN IF NOT EXISTS suggested_ean              varchar(14),
  ADD COLUMN IF NOT EXISTS attributes_justification   text;
`;

export const DOWN_SQL = `
ALTER TABLE ai_enrichment_suggestions
  DROP COLUMN IF EXISTS suggested_name,
  DROP COLUMN IF EXISTS name_justification,
  DROP COLUMN IF EXISTS suggested_tags,
  DROP COLUMN IF EXISTS suggested_meta_description,
  DROP COLUMN IF EXISTS suggested_slug,
  DROP COLUMN IF EXISTS suggested_weight,
  DROP COLUMN IF EXISTS suggested_dimensions,
  DROP COLUMN IF EXISTS suggested_brand,
  DROP COLUMN IF EXISTS suggested_ean,
  DROP COLUMN IF EXISTS attributes_justification;
`;

export const shorthands = {};

export function up(pgm: MigrationBuilder): void {
  pgm.sql(UP_SQL);
}

export function down(pgm: MigrationBuilder): void {
  pgm.sql(DOWN_SQL);
}
