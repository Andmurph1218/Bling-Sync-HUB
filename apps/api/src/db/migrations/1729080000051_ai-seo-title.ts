import type { MigrationBuilder } from 'node-pg-migrate';

/**
 * seoTitle gerado na chamada única de enriquecimento. Fica na sugestão e, ao
 * aprovar, no cadastro do HUB (PIM). Vai para a Nuvemshop só na publicação.
 */
export const UP_SQL = `
ALTER TABLE ai_enrichment_suggestions ADD COLUMN IF NOT EXISTS suggested_seo_title text;
ALTER TABLE master_products ADD COLUMN IF NOT EXISTS seo_title text;
`;

export const DOWN_SQL = `
ALTER TABLE master_products DROP COLUMN IF EXISTS seo_title;
ALTER TABLE ai_enrichment_suggestions DROP COLUMN IF EXISTS suggested_seo_title;
`;

export const shorthands = {};

export function up(pgm: MigrationBuilder): void {
  pgm.sql(UP_SQL);
}

export function down(pgm: MigrationBuilder): void {
  pgm.sql(DOWN_SQL);
}
