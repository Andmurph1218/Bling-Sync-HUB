import { loadConnectors } from '../connectors/load.js';
import { activeErpConnector } from '../connectors/strategy/factory.js';
import { isErpValidationRejection } from '../connectors/strategy/types.js';
import { query, withTransaction } from '../db/pool.js';
import { invalidateBrokenFormatCache } from './broken-format.service.js';
import { deriveShortDescription } from './short-description.js';

export interface SuggestionRow {
  id: string;
  product_id: string;
  erp_id: string;
  product_name: string | null;
  product_sku: string | null;
  suggested_ncm: string | null;
  ncm_justification: string | null;
  suggested_description: string | null;
  suggested_short_description?: string | null;
  suggested_name: string | null;
  name_justification: string | null;
  suggested_tags: string[] | string | null;
  suggested_meta_description: string | null;
  suggested_seo_title?: string | null;
  suggested_slug: string | null;
  suggested_weight: number | null;
  suggested_dimensions: string | null;
  suggested_brand: string | null;
  suggested_ean: string | null;
  attributes_justification: string | null;
  model: string;
  status: string;
  created_at: string;
  bling_sync_status?: string | null;
  bling_short_sync_status?: string | null;
  /** descricaoCurta atual: espelho local e snapshot do Bling. */
  current_short_description?: string | null;
  snapshot_short_description?: string | null;
  erp_format?: string | null;
  erp_variations?: unknown;
  erp_structure?: unknown;
}

export const EMPTY_VARIATION_PARENT_MESSAGE =
  'Produto com variações sem nenhuma variação no Bling: corrija no Bling (mude para Simples ou cadastre as variações).';
export const EMPTY_COMPOSITION_MESSAGE =
  'Produto com composição sem nenhum componente no Bling: corrija no Bling (mude para Simples ou cadastre os componentes).';

/** Mensagens locais e do Bling para cadastro que nenhum PATCH consegue gravar. */
const BROKEN_FORMAT_ERROR = /sem nenhuma? (variação|componente) no Bling|Obrigat\S* informar (as variações|ao menos um componente)/i;

function parseJson(value: unknown): unknown {
  return typeof value === 'string' ? (JSON.parse(value) as unknown) : value;
}

/**
 * Cadastro que o Bling recusa em qualquer PATCH, detectado pelo snapshot local
 * (zero chamada ao ERP):
 * - `V` com `variacoes: []` ("Obrigatório informar as variações do produto");
 *   snapshot sem a chave `variacoes` não bloqueia.
 * - `E` sem `estrutura.componentes` ou com a lista vazia ("Obrigatório informar
 *   ao menos um componente").
 */
export function brokenFormatReason(format: string | null | undefined, variations: unknown, structure: unknown): string | null {
  const variationList = parseJson(variations);
  if (format === 'V' && Array.isArray(variationList) && variationList.length === 0) return EMPTY_VARIATION_PARENT_MESSAGE;
  if (format === 'E') {
    const components = (parseJson(structure) as { componentes?: unknown } | null)?.componentes;
    if (!Array.isArray(components) || components.length === 0) return EMPTY_COMPOSITION_MESSAGE;
  }
  return null;
}

function assertWritableInErp(suggestion: SuggestionRow): void {
  const reason = brokenFormatReason(suggestion.erp_format, suggestion.erp_variations, suggestion.erp_structure);
  if (reason) throw Object.assign(new Error(reason), { statusCode: 422 });
}

export function gramsToKg(grams: number): number {
  return Math.round(grams) / 1000;
}

export function mmToCm(mm: number): number {
  return Math.round(mm) / 10;
}

/**
 * Curta a enviar: a sugerida (ou o recorte da descrição rica aprovada), mas só
 * quando o produto não tem `descricaoCurta` — nem no espelho nem no snapshot do
 * Bling. Curta existente é conteúdo do ERP e nunca é sobrescrita.
 */
function hasShortInErp(suggestion: SuggestionRow): boolean {
  return Boolean(suggestion.current_short_description?.trim() || suggestion.snapshot_short_description?.trim());
}

function shortToFill(suggestion: SuggestionRow): string | null {
  if (hasShortInErp(suggestion)) return null;
  return (
    suggestion.suggested_short_description?.trim() ||
    deriveShortDescription(suggestion.suggested_description, suggestion.suggested_name ?? suggestion.product_name)
  );
}

async function writableErp() {
  await loadConnectors();
  const erp = activeErpConnector();
  if (!erp.updateProductData) {
    throw Object.assign(new Error('O ERP ativo não aceita escrita de cadastro.'), { statusCode: 501 });
  }
  return erp;
}

export async function findSuggestion(id: string): Promise<SuggestionRow | null> {
  const rows = await query<SuggestionRow>(
    `SELECT s.id::text AS id, s.product_id::text AS product_id, mp.erp_id,
            mp.name AS product_name, mp.erp_sku AS product_sku,
            s.suggested_ncm, s.ncm_justification, s.suggested_description, s.suggested_short_description,
            s.suggested_name, s.name_justification,
            s.suggested_tags, s.suggested_meta_description, s.suggested_slug, s.suggested_seo_title,
            s.suggested_weight, s.suggested_dimensions, s.suggested_brand, s.suggested_ean,
            s.attributes_justification,
            s.model, s.status, s.created_at, s.bling_sync_status, s.bling_short_sync_status,
            mp.short_description AS current_short_description,
            mp.last_bling_snapshot->>'descricaoCurta' AS snapshot_short_description,
            mp.last_bling_snapshot->>'formato' AS erp_format,
            mp.last_bling_snapshot->'variacoes' AS erp_variations,
            mp.last_bling_snapshot->'estrutura' AS erp_structure
     FROM ai_enrichment_suggestions s
     INNER JOIN master_products mp ON mp.id = s.product_id
     WHERE s.id = $1
     LIMIT 1`,
    [id]
  );
  return rows.rows[0] ?? null;
}

/**
 * Aprova UMA sugestão: PATCH real no Bling via limitador de cota, depois
 * espelho local + status. Sem transação em volta do HTTP — se o PATCH falhar,
 * nada foi gravado no Bling e a sugestão continua pendente.
 */
export async function approveSuggestion(id: string, reviewerId: string | null): Promise<{ id: string; approved: true }> {
  const suggestion = await findSuggestion(id);
  if (!suggestion) throw Object.assign(new Error('Sugestão não encontrada.'), { statusCode: 404 });
  if (suggestion.status !== 'pending') {
    throw Object.assign(new Error(`A sugestão já está com status '${suggestion.status}'.`), { statusCode: 409 });
  }
  const tags =
    typeof suggestion.suggested_tags === 'string'
      ? (JSON.parse(suggestion.suggested_tags) as string[])
      : suggestion.suggested_tags;
  const shortDescription = shortToFill(suggestion);
  const hasContent =
    suggestion.suggested_ncm ||
    suggestion.suggested_description?.trim() ||
    shortDescription ||
    suggestion.suggested_name?.trim() ||
    (tags?.length ?? 0) > 0 ||
    suggestion.suggested_meta_description?.trim() ||
    suggestion.suggested_seo_title?.trim() ||
    suggestion.suggested_slug?.trim() ||
    suggestion.suggested_weight ||
    suggestion.suggested_dimensions?.trim() ||
    suggestion.suggested_brand?.trim() ||
    suggestion.suggested_ean?.trim();
  if (!hasContent) {
    throw Object.assign(new Error('A sugestão não tem conteúdo para gravar.'), { statusCode: 422 });
  }
  assertWritableInErp(suggestion);

  // SEO (tags/meta/slug) não existe no produto do Bling v3: fica só no espelho do HUB.
  const erp = await writableErp();
  try {
    await erp.updateProductData!(suggestion.erp_id, {
    ncm: suggestion.suggested_ncm ?? undefined,
    description: suggestion.suggested_description ?? undefined,
    shortDescription: shortDescription ?? undefined,
    title: suggestion.suggested_name ?? undefined,
    weight: suggestion.suggested_weight ?? undefined,
    dimensions: suggestion.suggested_dimensions ?? undefined,
    brand: suggestion.suggested_brand ?? undefined,
    ean: suggestion.suggested_ean ?? undefined,
    });
  } catch (error) {
    // 4xx do Bling = recusa de validação (GTIN/EAN, tipo, SKU duplicado, CEST…).
    // Retentar sem corrigir o cadastro só repete o erro: a sugestão sai de
    // 'pending' e o produto aparece na aba Cadastro Quebrado com o motivo.
    if (isErpValidationRejection(error)) {
      await query(
        `UPDATE ai_enrichment_suggestions
         SET status = 'blocked', blocked_at = now(), blocked_reason = $2
         WHERE id = $1 AND status = 'pending'`,
        [id, (error as Error).message]
      );
      invalidateBrokenFormatCache();
    }
    throw error;
  }

  await withTransaction(async (client) => {
    await client.query(
      `UPDATE ai_enrichment_suggestions
       SET status = 'approved', reviewed_at = now(), reviewed_by = $2
       WHERE id = $1 AND status = 'pending'`,
      [id, reviewerId]
    );
    if (suggestion.suggested_ncm) {
      await client.query(
        `UPDATE master_products
         SET ncm = $2, ncm_status = 'valid', ncm_validated_at = now(), ncm_validated_by = $3, updated_at = now()
         WHERE id = $1`,
        [suggestion.product_id, suggestion.suggested_ncm, reviewerId]
      );
    }
    await client.query(
      `UPDATE ai_enrichment_suggestions
       SET suggested_short_description = COALESCE($2, suggested_short_description),
           bling_short_sync_status = $3, bling_short_synced_at = now()
       WHERE id = $1`,
      [id, shortDescription, shortDescription ? 'sent' : hasShortInErp(suggestion) ? 'kept' : null]
    );
    if (shortDescription) {
      await client.query(
        `UPDATE master_products SET short_description = $2, updated_at = now() WHERE id = $1`,
        [suggestion.product_id, shortDescription]
      );
    }
    if (suggestion.suggested_description?.trim()) {
      await client.query(
        `UPDATE master_products SET description = $2, updated_at = now() WHERE id = $1`,
        [suggestion.product_id, suggestion.suggested_description]
      );
    }
    if (suggestion.suggested_name?.trim()) {
      await client.query(
        `UPDATE master_products SET name = $2, updated_at = now() WHERE id = $1`,
        [suggestion.product_id, suggestion.suggested_name.trim()]
      );
    }
    if ((tags?.length ?? 0) > 0) {
      await client.query(
        `UPDATE master_products SET keywords = $2, updated_at = now() WHERE id = $1`,
        [suggestion.product_id, tags]
      );
    }
    if (suggestion.suggested_seo_title?.trim()) {
      await client.query(
        `UPDATE master_products SET seo_title = $2, updated_at = now() WHERE id = $1`,
        [suggestion.product_id, suggestion.suggested_seo_title.trim()]
      );
    }
    if (suggestion.suggested_meta_description?.trim()) {
      await client.query(
        `UPDATE master_products SET meta_description = $2, updated_at = now() WHERE id = $1`,
        [suggestion.product_id, suggestion.suggested_meta_description.trim()]
      );
    }
    if (suggestion.suggested_slug?.trim()) {
      await client.query(
        `UPDATE master_products SET seo_slug = $2, updated_at = now() WHERE id = $1`,
        [suggestion.product_id, suggestion.suggested_slug.trim()]
      );
    }
    if (suggestion.suggested_brand?.trim()) {
      await client.query(
        `UPDATE master_products SET brand = $2, updated_at = now() WHERE id = $1`,
        [suggestion.product_id, suggestion.suggested_brand.trim()]
      );
    }
    // Peso/dimensões/EAN ficam na variante (default ou a primeira ativa).
    // A sugestão vem em g e mm; a variante guarda como o Bling: kg e cm.
    if (suggestion.suggested_weight || suggestion.suggested_dimensions?.trim() || suggestion.suggested_ean?.trim()) {
      const dims = suggestion.suggested_dimensions?.match(/^(\d{1,4})\s*[x×]\s*(\d{1,4})\s*[x×]\s*(\d{1,4})$/);
      const sets: string[] = [];
      const params: unknown[] = [];
      if (suggestion.suggested_weight && suggestion.suggested_weight > 0) {
        params.push(gramsToKg(suggestion.suggested_weight));
        sets.push(`net_weight = $${params.length}`);
      }
      if (dims) {
        params.push(mmToCm(Number(dims[1])), mmToCm(Number(dims[2])), mmToCm(Number(dims[3])));
        const base = params.length - 2;
        sets.push(`width = $${base}`, `height = $${base + 1}`, `depth = $${base + 2}`);
      }
      if (suggestion.suggested_ean?.trim()) {
        params.push(suggestion.suggested_ean.trim(), 'valid');
        sets.push(`ean = $${params.length - 1}`, `ean_status = $${params.length}`);
      }
      params.push(suggestion.product_id);
      await client.query(
        `UPDATE product_variants SET ${sets.join(', ')}, updated_at = now()
         WHERE id = (
           SELECT id FROM product_variants
           WHERE master_product_id = $${params.length} AND variant_status <> 'discontinued'
           ORDER BY is_default DESC, erp_sku ASC LIMIT 1
         )`,
        params
      );
    }
  });
  return { id, approved: true };
}

/**
 * Reenvio da descrição de uma sugestão já aprovada que nunca chegou ao Bling
 * (o PATCH antigo usava `descricao`, campo inexistente). Manda só
 * `descricaoComplementar`: nome/NCM/marca já foram aplicados e não são regravados.
 * Pai com variações vazio falha sem PATCH e continua 'needs_resend'.
 */
export async function resendDescription(id: string): Promise<{ id: string; resent: true }> {
  const suggestion = await findSuggestion(id);
  if (!suggestion) throw Object.assign(new Error('Sugestão não encontrada.'), { statusCode: 404 });
  if (suggestion.status !== 'approved' || suggestion.bling_sync_status !== 'needs_resend') {
    throw Object.assign(new Error('A sugestão não está marcada para reenvio.'), { statusCode: 409 });
  }
  if (!suggestion.suggested_description?.trim()) {
    throw Object.assign(new Error('A sugestão não tem descrição para reenviar.'), { statusCode: 422 });
  }
  try {
    assertWritableInErp(suggestion);
    const erp = await writableErp();
    await erp.updateProductData!(suggestion.erp_id, { description: suggestion.suggested_description });
  } catch (error) {
    // Formato quebrado (local ou recusado pelo Bling) não melhora com nova tentativa:
    // sai de 'needs_resend' para 'rejected_local' e libera a proteção do upsert.
    if (error instanceof Error && (BROKEN_FORMAT_ERROR.test(error.message) || isErpValidationRejection(error))) {
      await query(
        `UPDATE ai_enrichment_suggestions SET bling_sync_status = 'rejected_local', bling_synced_at = now()
         WHERE id = $1 AND bling_sync_status = 'needs_resend'`,
        [id]
      );
    }
    throw error;
  }
  await query(
    `UPDATE ai_enrichment_suggestions SET bling_sync_status = 'resent', bling_synced_at = now()
     WHERE id = $1 AND bling_sync_status = 'needs_resend'`,
    [id]
  );
  return { id, resent: true };
}

export type ShortResendOutcome = { result: 'sent' | 'kept'; detail: string };

/**
 * Reenvio da `descricaoCurta` para sugestões já aprovadas (a descrição rica foi
 * para `descricaoComplementar`, a curta ficou vazia). Nunca sobrescreve:
 * - snapshot/espelho com curta → 'kept' sem chamar o Bling;
 * - senão lê o produto no Bling (GET pelo limitador); se já tem curta → 'kept'
 *   e o espelho local passa a refletir o Bling;
 * - só então PATCH com `descricaoCurta` (recorte da descrição rica que o operador
 *   aprovou, ou a curta sugerida) → 'sent'.
 * Formato quebrado (V sem variações / E sem componentes) → 'rejected_local'.
 */
export async function resendShortDescription(id: string): Promise<ShortResendOutcome> {
  const suggestion = await findSuggestion(id);
  if (!suggestion) throw Object.assign(new Error('Sugestão não encontrada.'), { statusCode: 404 });
  if (suggestion.status !== 'approved' || suggestion.bling_short_sync_status) {
    throw Object.assign(new Error('A sugestão não está pendente de descrição curta.'), { statusCode: 409 });
  }
  const mark = (status: string, short: string | null = null) =>
    query(
      `UPDATE ai_enrichment_suggestions
       SET bling_short_sync_status = $2, bling_short_synced_at = now(),
           suggested_short_description = COALESCE($3, suggested_short_description)
       WHERE id = $1 AND bling_short_sync_status IS NULL`,
      [id, status, short]
    );

  if (hasShortInErp(suggestion)) {
    await mark('kept');
    return { result: 'kept', detail: 'O cadastro já tem descrição curta; mantida.' };
  }
  try {
    assertWritableInErp(suggestion);
  } catch (error) {
    await mark('rejected_local');
    throw error;
  }
  const short =
    suggestion.suggested_short_description?.trim() ||
    deriveShortDescription(suggestion.suggested_description, suggestion.suggested_name ?? suggestion.product_name);
  if (!short) throw Object.assign(new Error('Sem texto para a descrição curta.'), { statusCode: 422 });

  const erp = await writableErp();
  const current = (await erp.pullCatalogProduct(suggestion.erp_id)) as { descricaoCurta?: string | null } | null;
  const existing = current?.descricaoCurta?.trim();
  if (existing) {
    await query(`UPDATE master_products SET short_description = $2 WHERE id = $1`, [suggestion.product_id, existing]);
    await mark('kept');
    return { result: 'kept', detail: 'O Bling já tem descrição curta; mantida.' };
  }
  try {
    await erp.updateProductData!(suggestion.erp_id, { shortDescription: short });
  } catch (error) {
    if (error instanceof Error && (BROKEN_FORMAT_ERROR.test(error.message) || isErpValidationRejection(error))) await mark('rejected_local');
    throw error;
  }
  await mark('sent', short);
  await query(`UPDATE master_products SET short_description = $2, updated_at = now() WHERE id = $1`, [suggestion.product_id, short]);
  return { result: 'sent', detail: `descricaoCurta enviada (${short.length} caracteres).` };
}
