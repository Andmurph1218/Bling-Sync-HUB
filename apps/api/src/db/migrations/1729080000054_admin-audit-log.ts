import type { MigrationBuilder } from 'node-pg-migrate';

/**
 * Trilha de auditoria de ações administrativas sensíveis (ex.: forçar lote de
 * enriquecimento acima do hard cap do Gemini). Registra quem, quando, a ação
 * e o contexto (quantos produtos, custo estimado, motivo).
 */
export const UP_SQL = `
CREATE TABLE IF NOT EXISTS admin_audit_log (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  actor_id    uuid,
  actor_name  text,
  action      text NOT NULL,
  details     jsonb NOT NULL DEFAULT '{}',
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS admin_audit_log_action_idx ON admin_audit_log (action, created_at DESC);
`;

export const DOWN_SQL = `
DROP TABLE IF EXISTS admin_audit_log;
`;

export async function up(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(UP_SQL);
}

export async function down(pgm: MigrationBuilder): Promise<void> {
  pgm.sql(DOWN_SQL);
}
