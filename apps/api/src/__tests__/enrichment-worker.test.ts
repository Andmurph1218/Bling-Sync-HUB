import crypto from 'node:crypto';
import { newDb, DataType } from 'pg-mem';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DbPoolLike, query, setPool } from '../db/pool.js';
import { runAllMigrationsUp } from '../db/migrator.js';
import { setRedis } from '../lib/redis.js';
import { readBlingEnrichment } from '../connectors/bling/bling-erp.js';
import { ErpConnector } from '../connectors/strategy/types.js';
import { processEnrichmentBatch } from '../queues/enrichment-worker.js';
import * as enrichmentWorker from '../connectors/bling/local-snapshot-backfill.js';

describe('enriquecimento do catálogo', () => {
  let poolInstance: DbPoolLike;

  beforeAll(async () => {
    const mem = newDb();
    mem.public.registerFunction({
      name: 'gen_random_uuid',
      returns: DataType.uuid,
      impure: true,
      implementation: () => crypto.randomUUID(),
    });
    mem.public.registerFunction({
      name: 'trim',
      args: [DataType.text],
      returns: DataType.text,
      implementation: (value: string) => (value ? value.trim() : ''),
    });
    mem.public.registerFunction({
      name: 'length',
      args: [DataType.text],
      returns: DataType.integer,
      implementation: (value: string) => (value ? value.length : 0),
    });
    const pgAdapter = mem.adapters.createPg();
    poolInstance = new pgAdapter.Pool() as unknown as DbPoolLike;
    setPool(poolInstance);
    setRedis({ ping: async () => 'PONG', quit: async () => 'OK' });
    await runAllMigrationsUp({ stripPartitionClauseForMemDb: true });
  });

  afterAll(async () => {
    if (poolInstance) await poolInstance.end();
    setPool(null);
  });

  it.each([
    [{ variacoes: [{ tributacao: { ncm: '9405.10.99' } }, { tributacao: { ncm: 94051099 } }] }, '94051099'],
    [{ variacoes: [{ tributacao: { ncm: '94051099' } }, { tributacao: { ncm: '' } }] }, null],
    [{ variacoes: [{ tributacao: { ncm: '94051099' } }, { tributacao: { ncm: '85365090' } }] }, null],
    [{ variacoes: [{ tributacao: { ncm: '00000000' } }] }, null],
    [{ tributacao: { ncm: '123456789' } }, null],
  ])('planeja NCM local somente com dado completo e consistente: %j', (snapshot, expected) => {
    expect(enrichmentWorker).toHaveProperty('planLocalSnapshotRecovery');
    const plan = Reflect.get(enrichmentWorker, 'planLocalSnapshotRecovery')(snapshot);
    expect(plan.ncm).toBe(expected);
  });

  it('recupera NCM pendente e URL original mais recente sem promover capa ou duplicar sugestões', async () => {
    expect(enrichmentWorker).toHaveProperty('backfillLocalSnapshot');
    const source = 'https://orgbling.s3.amazonaws.com/local-recovery.jpg';
    const previous = `${source}?Expires=4102444800&Signature=old-fixture`;
    const fresh = `${source}?Expires=4200000000&Signature=new-fixture`;
    const snapshot = { variacoes: [{ tributacao: { ncm: '9405.10.99' } }], midia: { imagens: { internas: [{ link: fresh }] } } };
    const id = (await query<{ id: string }>(`INSERT INTO master_products (erp_id, erp_sku, last_bling_snapshot)
      VALUES ('local-recovery', 'LOCAL-RECOVERY', $1) RETURNING id`, [JSON.stringify(snapshot)])).rows[0].id;
    await query(`INSERT INTO product_images (master_product_id, source_url, url_normalized, source_platform, width, height, quality_score, rights_status, is_cover_eligible)
      VALUES ($1, $2, $3, 'bling', 375, 500, 70, 'owned', false)`, [id, previous, source]);
    const recover = Reflect.get(enrichmentWorker, 'backfillLocalSnapshot');
    expect(await recover(id)).toEqual({ ncmUpdated: true, imageUrlsUpdated: 1 });
    expect(await recover(id)).toEqual({ ncmUpdated: false, imageUrlsUpdated: 0 });
    expect((await query(`SELECT ncm, ncm_status, ncm_fiscal_risk FROM master_products WHERE id=$1`, [id])).rows[0])
      .toEqual({ ncm: '94051099', ncm_status: 'pending_approval', ncm_fiscal_risk: true });
    expect((await query(`SELECT proposed_ncm, status FROM ncm_manual_suggestions WHERE master_product_id=$1`, [id])).rows)
      .toEqual([{ proposed_ncm: '9405.10.99', status: 'pending_first' }]);
    expect((await query(`SELECT source_url, width, height, is_cover_eligible, quality_score FROM product_images WHERE master_product_id=$1`, [id])).rows[0])
      .toEqual({ source_url: fresh, width: 375, height: 500, is_cover_eligible: false, quality_score: 70 });
    snapshot.midia.imagens.internas[0].link = previous;
    await query(`UPDATE master_products SET last_bling_snapshot=$2 WHERE id=$1`, [id, JSON.stringify(snapshot)]);
    expect(await recover(id)).toEqual({ ncmUpdated: false, imageUrlsUpdated: 0 });
    expect((await query(`SELECT source_url FROM product_images WHERE master_product_id=$1`, [id])).rows[0].source_url).toBe(fresh);
  });

  it('lê imagem, NCM e categoria do produto do Bling', () => {
    const data = readBlingEnrichment({
      tributacao: { ncm: '9405.10.99' },
      categoria: { id: 901, descricao: 'Luminárias' },
      midia: { imagens: { internas: [{ link: 'https://orgbling.s3.amazonaws.com/capa.jpg' }] } },
      imagemURL: 'https://orgbling.s3.amazonaws.com/capa.jpg',
    });
    expect(data.ncm).toBe('94051099');
    expect(data.category).toBe('Luminárias');
    expect(data.erpCategoryId).toBe('901');
    expect(data.images).toEqual(['https://orgbling.s3.amazonaws.com/capa.jpg']);
  });

  it('grava capa e NCM no HUB e recalcula a completude sem escrever no ERP', async () => {
    const created = await query<{ id: string }>(
      `INSERT INTO master_products (erp_id, erp_sku, name, bling_tipo, product_format, ncm, ncm_status)
       VALUES ('erp-enrich', 'ENR-1', 'Sem foto', 'P', 'S', NULL, 'unknown')
       RETURNING id`
    );
    const productId = created.rows[0]!.id;
    await query(
      `INSERT INTO product_variants (master_product_id, erp_sku, is_default, price)
       VALUES ($1, 'ENR-1', true, 10)`,
      [productId]
    );
    let writes = 0;
    const erp = {
      fetchProductEnrichmentData: async () => ({
        images: ['https://orgbling.s3.amazonaws.com/capa.jpg', 'https://orgbling.s3.amazonaws.com/galeria.jpg'],
        ncm: '94051099',
        category: 'Luminárias',
        erpCategoryId: '901',
      }),
      createProduct: async () => {
        writes += 1;
        return { erp_id: '0', stockWarning: null };
      },
    } as unknown as ErpConnector;

    const report = await processEnrichmentBatch(erp, '');
    expect(report.enriched).toBe(1);
    expect(writes).toBe(0);

    const image = await query<{
      master_product_id: string;
      is_cover_eligible: boolean;
      rights_status: string;
      url_normalized: string;
      position_bling: number;
    }>(
      `SELECT master_product_id::text AS master_product_id, is_cover_eligible, rights_status, url_normalized, position_bling
       FROM product_images
       WHERE rights_status = 'pending'`
    );
    // O índice por produto do pg-mem não enxerga a linha depois de recriar o check de rights_status.
    const mine = image.rows
      .filter((row) => row.master_product_id === productId)
      .sort((a, b) => a.position_bling - b.position_bling);
    expect(mine[0]).toEqual({
      master_product_id: productId,
      is_cover_eligible: false,
      rights_status: 'pending',
      url_normalized: 'https://orgbling.s3.amazonaws.com/capa.jpg',
      position_bling: 1,
    });
    expect(mine.every((row) => row.rights_status === 'pending' && row.is_cover_eligible === false)).toBe(true);
    const queued = await query<{ master_product_id: string; stage: string }>(
      `SELECT master_product_id::text AS master_product_id, stage FROM image_processing_queue WHERE stage = 'queued'`
    );
    expect(queued.rows.filter((row) => row.master_product_id === productId)).toHaveLength(2);

    const product = await query<{ ncm: string; ncm_status: string; ncm_fiscal_risk: boolean; category: string; worst_score: number | null }>(
      `SELECT ncm, ncm_status, ncm_fiscal_risk, category, worst_score FROM master_products WHERE id = $1`,
      [productId]
    );
    expect(product.rows[0]?.ncm).toBe('94051099');
    expect(product.rows[0]?.ncm_status).toBe('pending_approval');
    expect(product.rows[0]?.ncm_fiscal_risk).toBe(true);
    expect(product.rows[0]?.category).toBe('Luminárias');
    expect((await query<{ erp_category_id: string }>(`SELECT erp_category_id FROM master_products WHERE id = $1`, [productId])).rows[0]?.erp_category_id).toBe('901');
    expect(product.rows[0]?.worst_score).not.toBeNull();
    const suggestion = await query<{ status: string; source_platform: string; proposed_ncm: string }>(
      `SELECT status, source_platform, proposed_ncm FROM ncm_manual_suggestions WHERE master_product_id = $1`,
      [productId]
    );
    expect(suggestion.rows[0]).toEqual({
      status: 'pending_first',
      source_platform: 'bling',
      proposed_ncm: '9405.10.99',
    });
  });

  it('reaproveita o snapshot local completo e evita consultar novamente campos ausentes', async () => {
    const { BlingErpConnector, LiveBlingCatalogReader } = await import('../connectors/bling/bling-erp.js');
    await query(`INSERT INTO master_products (erp_id, erp_sku, name, bling_tipo, product_format, last_bling_snapshot, last_bling_sync)
      VALUES ('erp-a-local-snapshot', 'LOCAL-SNAPSHOT', 'Local', 'P', 'S', $1, now())`,
      [JSON.stringify({ id: 'local-snapshot', tributacao: { ncm: '94051099' }, imagemURL: 'https://orgbling.s3.amazonaws.com/local.jpg' })]);
    class NoNetworkReader extends LiveBlingCatalogReader {
      override async pull(): Promise<unknown> { throw new Error('rede não deveria ser usada'); }
    }
    const connector = new BlingErpConnector(new NoNetworkReader());
    expect(await connector.fetchProductEnrichmentData('erp-a-local-snapshot')).toMatchObject({ ncm: '94051099', images: ['https://orgbling.s3.amazonaws.com/local.jpg'] });

    await query(`INSERT INTO master_products (erp_id, erp_sku, name, bling_tipo, product_format)
      VALUES ('negative-cache', 'NEGATIVE-CACHE', 'Sem dados na origem', 'P', 'S')`);
    let reads = 0;
    const erp = { fetchProductEnrichmentData: async () => { reads += 1; return { images: [], ncm: '', category: '' }; } } as unknown as ErpConnector;
    await processEnrichmentBatch(erp, 'negative-');
    const firstReads = reads;
    expect(firstReads).toBeGreaterThan(0);
    await processEnrichmentBatch(erp, 'negative-');
    expect(reads).toBe(firstReads);
  });

  it('recupera de 429 transitório e isola falha individual sem derrubar o lote inteiro', async () => {
    await query(
      `INSERT INTO master_products (erp_id, erp_sku, name, bling_tipo, product_format, ncm, ncm_status)
       VALUES ('erp-z-429', 'Z-429', 'Produto com 429', 'P', 'S', NULL, 'unknown'),
              ('erp-z-err', 'Z-ERR', 'Produto com erro isolado', 'P', 'S', NULL, 'unknown'),
              ('erp-z-ok',  'Z-OK',  'Produto seguinte ok', 'P', 'S', NULL, 'unknown')`
    );

    let attempts429 = 0;
    const erp = {
      fetchProductEnrichmentData: async (erpId: string) => {
        if (erpId === 'erp-z-429') {
          attempts429 += 1;
          if (attempts429 === 1) {
            throw new Error('bling /produtos/erp-z-429 -> 429 TOO_MANY_REQUESTS');
          }
          return { images: [], ncm: '85365090', category: 'Elétrica' };
        }
        if (erpId === 'erp-z-err') {
          throw new Error('falha isolada de cadastro');
        }
        return { images: [], ncm: '85369090', category: 'Elétrica' };
      },
    } as unknown as ErpConnector;

    const report = await processEnrichmentBatch(erp, 'erp-z-');
    expect(attempts429).toBe(2);
    expect(report.processed).toBe(3);
    expect(report.enriched).toBe(2);
  });
});
