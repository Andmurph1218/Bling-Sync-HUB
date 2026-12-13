import type { MigrationBuilder } from 'node-pg-migrate';

/**
 * Saneamento do catálogo: veredito da IA nos alertas de duplicidade
 * (a IA analisa 1 alerta por par; o espelho recebe o mesmo veredito) e
 * tabela de cadastros frágeis pré-filtrados em SQL e classificados pelo Gemini.
 * 'merged' fecha o alerta do produto que virou duplicata arquivada do mestre.
 */
export const UP_SQL = `
ALTER TABLE duplicate_alerts
  DROP CONSTRAINT IF EXISTS duplicate_alerts_status_check;
-- pg-mem nomeia o CHECK inline como constraint_2 (o Postgres usa status_check).
ALTER TABLE duplicate_alerts
  DROP CONSTRAINT IF EXISTS duplicate_alerts_constraint_2;

ALTER TABLE duplicate_alerts
  ADD CONSTRAINT duplicate_alerts_status_check
  CHECK (status IN ('open', 'resolved', 'merged'));

ALTER TABLE duplicate_alerts
  ADD COLUMN IF NOT EXISTS ai_verdict text,
  ADD COLUMN IF NOT EXISTS ai_justification text;

ALTER TABLE duplicate_alerts
  ADD CONSTRAINT duplicate_alerts_ai_verdict_check
  CHECK (ai_verdict IS NULL OR ai_verdict IN ('same_product', 'different'));

CREATE TABLE IF NOT EXISTS catalog_fragile_candidates (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id       uuid NOT NULL UNIQUE REFERENCES master_products(id) ON DELETE CASCADE,
  criteria_count   int NOT NULL,
  criteria         jsonb NOT NULL DEFAULT '[]',
  ai_verdict       text CHECK (ai_verdict IS NULL OR ai_verdict IN ('disposable', 'useful')),
  ai_justification text,
  status           text NOT NULL DEFAULT 'pending'
                     CHECK (status IN ('pending', 'archived', 'dismissed')),
  created_at       timestamptz NOT NULL DEFAULT now(),
  reviewed_at      timestamptz
);

CREATE INDEX IF NOT EXISTS catalog_fragile_candidates_status
  ON catalog_fragile_candidates (status, created_at);
`;

export const DOWN_SQL = `
DROP TABLE IF EXISTS catalog_fragile_candidates;
ALTER TABLE duplicate_alerts
  DROP CONSTRAINT IF EXISTS duplicate_alerts_status_check,
  DROP COLUMN IF EXISTS ai_verdict,
  DROP COLUMN IF EXISTS ai_justification;
ALTER TABLE duplicate_alerts
  ADD CONSTRAINT duplicate_alerts_status_check CHECK (status IN ('open', 'resolved'));
`;

export const shorthands = {};

export function up(pgm: MigrationBuilder): void {
  pgm.sql(UP_SQL);
}

export function down(pgm: MigrationBuilder): void {
  pgm.sql(DOWN_SQL);
}
