import { loadConnectors } from '../connectors/load.js';
import { activeErpConnector } from '../connectors/strategy/factory.js';
import { query, withTransaction } from '../db/pool.js';

export interface SuggestionRow {
  id: string;
  product_id: string;
  erp_id: string;
  product_name: string | null;
  product_sku: string | null;
  suggested_ncm: string | null;
  ncm_justification: string | null;
  suggested_description: string | null;
  suggested_name: string | null;
  name_justification: string | null;
  suggested_tags: string[] | string | null;
  suggested_meta_description: string | null;
  suggested_slug: string | null;
  suggested_weight: number | null;
  suggested_dimensions: string | null;
  suggested_brand: string | null;
  suggested_ean: string | null;
  attributes_justification: string | null;
  model: string;
  status: string;
  created_at: string;
}

export function gramsToKg(grams: number): number {
  return Math.round(grams) / 1000;
}

export function mmToCm(mm: number): number {
  return Math.round(mm) / 10;
}

export async function findSuggestion(id: string): Promise<SuggestionRow | null> {
  const rows = await query<SuggestionRow>(
    `SELECT s.id::text AS id, s.product_id::text AS product_id, mp.erp_id,
            mp.name AS product_name, mp.erp_sku AS product_sku,
            s.suggested_ncm, s.ncm_justification, s.suggested_description,
            s.suggested_name, s.name_justification,
            s.suggested_tags, s.suggested_meta_description, s.suggested_slug,
            s.suggested_weight, s.suggested_dimensions, s.suggested_brand, s.suggested_ean,
            s.attributes_justification,
            s.model, s.status, s.created_at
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
  const hasContent =
    suggestion.suggested_ncm ||
    suggestion.suggested_description?.trim() ||
    suggestion.suggested_name?.trim() ||
    (tags?.length ?? 0) > 0 ||
    suggestion.suggested_meta_description?.trim() ||
    suggestion.suggested_slug?.trim() ||
    suggestion.suggested_weight ||
    suggestion.suggested_dimensions?.trim() ||
    suggestion.suggested_brand?.trim() ||
    suggestion.suggested_ean?.trim();
  if (!hasContent) {
    throw Object.assign(new Error('A sugestão não tem conteúdo para gravar.'), { statusCode: 422 });
  }

  await loadConnectors();
  const erp = activeErpConnector();
  if (!erp.updateProductData) {
    throw Object.assign(new Error('O ERP ativo não aceita escrita de cadastro.'), { statusCode: 501 });
  }
  await erp.updateProductData(suggestion.erp_id, {
    ncm: suggestion.suggested_ncm ?? undefined,
    description: suggestion.suggested_description ?? undefined,
    title: suggestion.suggested_name ?? undefined,
    tags: tags ?? undefined,
    metaDescription: suggestion.suggested_meta_description ?? undefined,
    slug: suggestion.suggested_slug ?? undefined,
    weight: suggestion.suggested_weight ?? undefined,
    dimensions: suggestion.suggested_dimensions ?? undefined,
    brand: suggestion.suggested_brand ?? undefined,
    ean: suggestion.suggested_ean ?? undefined,
  });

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
