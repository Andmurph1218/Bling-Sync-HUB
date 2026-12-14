import type { MigrationBuilder } from 'node-pg-migrate';

export const UP_SQL = `
CREATE TABLE IF NOT EXISTS pilot_runs (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  status     text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'stopped')),
  skus       jsonb NOT NULL DEFAULT '[]',
  started_by text,
  started_at timestamptz NOT NULL DEFAULT now(),
  stopped_at timestamptz
);
`;

export const DOWN_SQL = `DROP TABLE IF EXISTS pilot_runs;`;

export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(UP_SQL);
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(DOWN_SQL);
}
