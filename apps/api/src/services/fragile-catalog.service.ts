import { query } from '../db/pool.js';
import { GeminiEnrichmentService } from './gemini-enrichment.service.js';

/**
 * Detector de cadastros frágeis ("lixo"). O pré-filtro roda 100% em SQL —
 * só quem acumula 3+ critérios gasta uma chamada do Gemini para o veredito.
 * Critérios: preço 0, estoque 0 em todos os depósitos, sem imagem elegível,
 * nome < 15 caracteres ou igual ao SKU (SKU mascarado como nome).
 */
export const FRAGILE_MIN_CRITERIA = 3;

export interface FragileCandidate {
  productId: string;
  criteria: string[];
}

/**
 * Flags agregadas por JOIN (sem subqueries correlacionadas no SELECT — o pg-mem
 * dos testes não resolve `mp.*` dentro de EXISTS escalar).
 */
const FRAGILE_SELECT_SQL = `
  SELECT mp.id::text AS product_id, mp.name, mp.erp_sku,
    (COALESCE(agg.max_price, 0) <= 0) AS no_price,
    (COALESCE(agg.variant_stock, 0) + COALESCE(st.balance_stock, 0) <= 0) AS no_stock,
    (img.has_image IS NOT TRUE) AS no_image,
    (length(trim(mp.name)) < 15 OR lower(trim(mp.name)) = lower(trim(mp.erp_sku))) AS bad_name
  FROM master_products mp
  LEFT JOIN (
    SELECT master_product_id, MAX(price) AS max_price, SUM(stock) AS variant_stock
    FROM product_variants GROUP BY master_product_id
  ) agg ON agg.master_product_id = mp.id
  LEFT JOIN (
    SELECT pv.master_product_id, SUM(vsb.saldo_fisico) AS balance_stock
    FROM variant_stock_balances vsb
    JOIN product_variants pv ON pv.id = vsb.variant_id
    GROUP BY pv.master_product_id
  ) st ON st.master_product_id = mp.id
  LEFT JOIN (
    SELECT master_product_id, true AS has_image
    FROM product_images WHERE is_cover_eligible = true GROUP BY master_product_id
  ) img ON img.master_product_id = mp.id`;

function criteriaOf(flags: { noPrice: boolean; noStock: boolean; noImage: boolean; badName: boolean }): string[] {
  const criteria: string[] = [];
  if (flags.noPrice) criteria.push('price');
  if (flags.noStock) criteria.push('stock');
  if (flags.noImage) criteria.push('image');
  if (flags.badName) criteria.push('name');
  return criteria;
}

/** Lista produtos ativos com 3+ critérios de fragilidade, sem veredito pendente repetido. */
export async function selectFragileCandidates(limit: number): Promise<FragileCandidate[]> {
  const rows = await query<{
    product_id: string; no_price: boolean; no_stock: boolean; no_image: boolean; bad_name: boolean;
  }>(
    `${FRAGILE_SELECT_SQL}
     WHERE mp.catalog_status = 'active' AND mp.archived_at IS NULL
       AND mp.id NOT IN (SELECT product_id FROM catalog_fragile_candidates WHERE status = 'pending')
       AND (((COALESCE(agg.max_price, 0) <= 0)::int)
          + ((COALESCE(agg.variant_stock, 0) + COALESCE(st.balance_stock, 0) <= 0)::int)
          + ((img.has_image IS NOT TRUE)::int)
          + ((length(trim(mp.name)) < 15 OR lower(trim(mp.name)) = lower(trim(mp.erp_sku)))::int)) >= $1
     ORDER BY mp.id
     LIMIT $2`,
    [FRAGILE_MIN_CRITERIA, Math.max(1, Math.floor(limit))]
  );
  return rows.rows.map((row) => ({
    productId: row.product_id,
    criteria: criteriaOf({ noPrice: row.no_price, noStock: row.no_stock, noImage: row.no_image, badName: row.bad_name }),
  }));
}

/**
 * Pede ao Gemini o score de descarte e grava em catalog_fragile_candidates.
 * A decisão de arquivar continua humana — aqui só registramos a classificação.
 */
export async function processFragileJob(
  productId: string,
  service: GeminiEnrichmentService = new GeminiEnrichmentService()
): Promise<{ verdict: 'disposable' | 'useful' | null; candidateId: string | null }> {
  const rows = await query<{
    product_id: string; name: string | null; erp_sku: string | null;
    no_price: boolean; no_stock: boolean; no_image: boolean; bad_name: boolean;
  }>(
    `${FRAGILE_SELECT_SQL}
     WHERE mp.id = $1 AND mp.catalog_status = 'active' AND mp.archived_at IS NULL`,
    [productId]
  );
  const product = rows.rows[0];
  if (!product) return { verdict: null, candidateId: null };
  const criteria = criteriaOf({
    noPrice: product.no_price, noStock: product.no_stock, noImage: product.no_image, badName: product.bad_name,
  });

  const verdict = await service.classifyFragile({
    name: product.name,
    sku: product.erp_sku,
    hasPrice: !product.no_price,
    hasStock: !product.no_stock,
    hasImage: !product.no_image,
  });

  const inserted = await query<{ id: string }>(
    `INSERT INTO catalog_fragile_candidates (
       product_id, criteria_count, criteria, ai_verdict, ai_justification, status
     ) VALUES ($1, $2, $3, $4, $5, 'pending')
     ON CONFLICT (product_id) DO UPDATE SET
       criteria_count = EXCLUDED.criteria_count,
       criteria = EXCLUDED.criteria,
       ai_verdict = EXCLUDED.ai_verdict,
       ai_justification = EXCLUDED.ai_justification,
       status = 'pending', reviewed_at = NULL
     RETURNING id::text AS id`,
    [
      productId,
      criteria.length,
      JSON.stringify(criteria),
      verdict.disposable ? 'disposable' : 'useful',
      verdict.justification,
    ]
  );
  return {
    verdict: verdict.disposable ? 'disposable' : 'useful',
    candidateId: inserted.rows[0]?.id ?? null,
  };
}
