import { withTransaction } from '../../db/pool.js';
import { isAllowedImageHost, normalizeImageUrl } from '../../engines/iqre.js';
import { saveNcmAndCategory } from '../../queues/enrichment-worker.js';
import { readBlingEnrichment } from './bling-erp.js';

export function planLocalSnapshotRecovery(snapshot: unknown): { ncm: string | null; images: string[] } {
  type TaxRecord = { tributacao?: { ncm?: unknown }; ncm?: unknown };
  const record = (snapshot && typeof snapshot === 'object' ? snapshot : {}) as TaxRecord & { variacoes?: TaxRecord[] };
  const normalizeNcm = (value: unknown): string | null => {
    const text = typeof value === 'string' || typeof value === 'number' ? String(value).trim() : '';
    if (!/^(?:\d{8}|\d{4}\.\d{2}\.\d{2})$/.test(text)) return null;
    const digits = text.replace(/\D/g, '');
    return digits === '00000000' ? null : digits;
  };
  const variants = Array.isArray(record.variacoes) ? record.variacoes : [];
  const codes = variants.map((variant) => normalizeNcm(variant?.tributacao?.ncm ?? variant?.ncm));
  const inherited = codes.length > 0 && codes[0] && codes.every((code) => code === codes[0]) ? codes[0] : null;
  return {
    ncm: normalizeNcm(record.tributacao?.ncm ?? record.ncm) ?? inherited,
    images: readBlingEnrichment(snapshot).images.filter((url) => isAllowedImageHost(url, 'bling') && new URL(url).hostname !== 'api.bling.com.br'),
  };
}

function signedImageExpiry(rawUrl: string): number | null {
  const params = new Map([...new URL(rawUrl).searchParams].map(([key, value]) => [key.toLowerCase(), value]));
  const expires = params.get('expires');
  if (expires && /^\d+$/.test(expires)) return Number(expires) * 1000;
  const date = params.get('x-amz-date')?.match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/);
  const seconds = Number(params.get('x-amz-expires'));
  return date && seconds > 0
    ? Date.UTC(Number(date[1]), Number(date[2]) - 1, Number(date[3]), Number(date[4]), Number(date[5]), Number(date[6])) + seconds * 1000
    : null;
}

export async function backfillLocalSnapshot(productId: string, options: { recoverNcm?: boolean } = {}): Promise<{ ncmUpdated: boolean; imageUrlsUpdated: number }> {
  return withTransaction(async (client) => {
    const product = await client.query<{ last_bling_snapshot: unknown }>(
      `SELECT last_bling_snapshot FROM master_products
       WHERE id = $1 AND erp_provider = 'bling' AND catalog_status = 'active' AND archived_at IS NULL FOR UPDATE`,
      [productId]
    );
    if (!product.rows[0]) return { ncmUpdated: false, imageUrlsUpdated: 0 };
    const plan = planLocalSnapshotRecovery(product.rows[0].last_bling_snapshot);
    const ncmUpdated = options.recoverNcm !== false && plan.ncm ? await saveNcmAndCategory(client, productId, plan.ncm, '') : false;
    const images = await client.query<{ id: string; source_url: string | null; url_normalized: string; is_cover_eligible: boolean }>(
      `SELECT id, source_url, url_normalized, is_cover_eligible FROM product_images WHERE master_product_id = $1`, [productId]
    );
    if (images.rows.some((image) => image.is_cover_eligible)) return { ncmUpdated, imageUrlsUpdated: 0 };
    const sources = new Map(plan.images.map((url) => [normalizeImageUrl(url), url]));
    let imageUrlsUpdated = 0;
    for (const image of images.rows) {
      const fresh = sources.get(image.url_normalized);
      if (!fresh || fresh === image.source_url) continue;
      const expiry = signedImageExpiry(fresh);
      const currentExpiry = image.source_url ? signedImageExpiry(image.source_url) : null;
      if ((expiry !== null && expiry <= Date.now()) || (currentExpiry !== null && (expiry === null || expiry < currentExpiry))) continue;
      const updated = await client.query(
        `UPDATE product_images SET source_url = $2, updated_at = now() WHERE id = $1`, [image.id, fresh]
      );
      imageUrlsUpdated += updated.rowCount ?? 0;
      await client.query(
        `UPDATE image_processing_queue SET source_url = $3
         WHERE master_product_id = $1 AND url_normalized = $2 AND source_url = $4
           AND stage IN ('queued', 'failed') AND locked_at IS NULL`,
        [productId, image.url_normalized, fresh, image.source_url]
      );
    }
    return { ncmUpdated, imageUrlsUpdated };
  });
}
