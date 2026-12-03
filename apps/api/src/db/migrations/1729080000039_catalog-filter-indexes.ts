import type { MigrationBuilder } from 'node-pg-migrate';

export const UP_SQL = `
CREATE INDEX IF NOT EXISTS channel_listing_links_filter_status
  ON channel_listing_links (channel, link_status, product_id);
CREATE INDEX IF NOT EXISTS channel_readiness_scores_filter_product
  ON channel_readiness_scores (master_product_id, variant_id);
CREATE INDEX IF NOT EXISTS channel_readiness_scores_filter_ns
  ON channel_readiness_scores (score_ns, master_product_id);
CREATE INDEX IF NOT EXISTS channel_readiness_scores_filter_ml
  ON channel_readiness_scores (score_ml, master_product_id);
CREATE INDEX IF NOT EXISTS product_variants_filter_active
  ON product_variants (master_product_id, is_active, id);
`;

export const DOWN_SQL = `
DROP INDEX IF EXISTS product_variants_filter_active;
DROP INDEX IF EXISTS channel_readiness_scores_filter_ml;
DROP INDEX IF EXISTS channel_readiness_scores_filter_ns;
DROP INDEX IF EXISTS channel_readiness_scores_filter_product;
DROP INDEX IF EXISTS channel_listing_links_filter_status;
`;

export const shorthands = {};

export function up(pgm: MigrationBuilder): void {
  pgm.sql(UP_SQL);
}

export function down(pgm: MigrationBuilder): void {
  pgm.sql(DOWN_SQL);
}
