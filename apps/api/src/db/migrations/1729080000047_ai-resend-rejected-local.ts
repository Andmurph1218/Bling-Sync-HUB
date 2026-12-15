import type { MigrationBuilder } from 'node-pg-migrate';

/**
 * Descrições 'needs_resend' cujo reenvio o Bling recusou por formato quebrado
 * (V sem variações / E sem componentes) não melhoram com nova tentativa: viram
 * 'rejected_local', liberando a proteção do upsert. Nada é apagado.
 */
export const UP_SQL = `
UPDATE ai_enrichment_suggestions
SET bling_sync_status = 'rejected_local', bling_synced_at = now()
WHERE bling_sync_status = 'needs_resend'
  AND id IN (
    SELECT suggestion_id FROM ai_approval_batch_items
    WHERE status = 'failed'
      AND (error LIKE '%Obrigat%componente%' OR error LIKE 'Obrigat%varia%')
  );
`;

export const DOWN_SQL = `
UPDATE ai_enrichment_suggestions
SET bling_sync_status = 'needs_resend'
WHERE bling_sync_status = 'rejected_local';
`;

export const shorthands = {};

export function up(pgm: MigrationBuilder): void {
  pgm.sql(UP_SQL);
}

export function down(pgm: MigrationBuilder): void {
  pgm.sql(DOWN_SQL);
}
