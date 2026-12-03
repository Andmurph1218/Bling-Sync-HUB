import type { MigrationBuilder } from 'node-pg-migrate';

export const UP_SQL = `
ALTER TABLE master_products ADD COLUMN erp_snapshot_complete boolean NOT NULL DEFAULT false;
ALTER TABLE master_products ADD COLUMN erp_snapshot_at timestamptz;
ALTER TABLE master_products ADD COLUMN erp_enrichment_checked_at timestamptz;
ALTER TABLE master_products ADD COLUMN erp_commerce_checked_at timestamptz;
`;

export const DOWN_SQL = `
ALTER TABLE master_products DROP COLUMN erp_commerce_checked_at;
ALTER TABLE master_products DROP COLUMN erp_enrichment_checked_at;
ALTER TABLE master_products DROP COLUMN erp_snapshot_at;
ALTER TABLE master_products DROP COLUMN erp_snapshot_complete;
`;

export async function up(pgm: MigrationBuilder): Promise<void> { pgm.sql(UP_SQL); }
export async function down(pgm: MigrationBuilder): Promise<void> { pgm.sql(DOWN_SQL); }
