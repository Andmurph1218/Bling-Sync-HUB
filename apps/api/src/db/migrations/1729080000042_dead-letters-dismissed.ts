import type { MigrationBuilder } from 'node-pg-migrate';

/**
 * 'dismissed' fecha cartas mortas de uma fila sem reprocessar —
 * usado por "Limpar Erros Desta Fila" quando a falha já foi corrigida na origem.
 */
export const UP_SQL = `
ALTER TABLE dead_letters
  DROP CONSTRAINT IF EXISTS dead_letters_status_check;
-- pg-mem pode nomear o CHECK inline como constraint_1/2 (o Postgres usa status_check).
ALTER TABLE dead_letters
  DROP CONSTRAINT IF EXISTS dead_letters_constraint_1,
  DROP CONSTRAINT IF EXISTS dead_letters_constraint_2;

ALTER TABLE dead_letters
  ADD CONSTRAINT dead_letters_status_check
  CHECK (status IN ('open', 'replayed', 'dismissed'));
`;

export const DOWN_SQL = `
UPDATE dead_letters SET status = 'replayed' WHERE status = 'dismissed';
ALTER TABLE dead_letters
  DROP CONSTRAINT IF EXISTS dead_letters_status_check,
  DROP CONSTRAINT IF EXISTS dead_letters_constraint_2;
ALTER TABLE dead_letters
  ADD CONSTRAINT dead_letters_status_check CHECK (status IN ('open', 'replayed'));
`;

export const shorthands = {};

export function up(pgm: MigrationBuilder): void {
  pgm.sql(UP_SQL);
}

export function down(pgm: MigrationBuilder): void {
  pgm.sql(DOWN_SQL);
}
