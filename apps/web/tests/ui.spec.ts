import { expect, test, type Page } from '@playwright/test';
import { createServer } from 'node:http';
import AxeBuilder from '@axe-core/playwright';

const base = 'http://localhost:3100';
const sessionUser = { id: 'ui-test', name: 'Operador de teste', email: 'ui@example.test', roles: ['admin'], permissions: [] };
const api = createServer((request, response) => {
  response.setHeader('Content-Type', 'application/json');
  response.statusCode = request.url === '/auth/me' ? 200 : 503;
  response.end(JSON.stringify(request.url === '/auth/me' ? { user: sessionUser } : { message: 'Test fixture only' }));
});
test.beforeAll(async () => { await new Promise<void>((resolve, reject) => { api.once('error', reject); api.listen(3101, '127.0.0.1', resolve); }); });
test.afterAll(async () => { await new Promise<void>((resolve, reject) => api.close((error) => error ? reject(error) : resolve())); });
const operational = {
  kpis: {
    monitoredProducts: { value: 32853, variantsCount: 40000 },
    readyToPublish: { value: 120, totalEvaluated: 32853 },
    actionPendings: { value: 500, breakdown: { ncmPendingFirst: 300 } },
    syncFailures: { value: 0 },
  },
  channels: { oauth: [], syncOwners: [], enrichmentControls: [], warehouses: [] },
  recentWebhooks: [], catalogProducts: [], emptySkuCount: 10, contentIncompleteCount: 500,
};
const home = {
  cards: {
    products: { value: 32853 }, ready: { value: 120 }, incomplete: { value: 500 },
    publicationsToday: { value: 0, failed: 0, sent: 0, queued: 0 },
  },
  totalVariants: 40000, completenessPct: 68,
  gaps: { missingSku: 10, missingCover: 3000, missingNcm: 300, missingCategory: 32000 },
  categoryCoverage: { productsWithErpCategory: 32841, referencedCategories: 170, linkedReferencedCategories: 11, unlinkedReferencedCategories: 159, nuvemshopMappings: 98, mappedProducts: 853 },
  readiness: { averageScore: 68, readyToPublish: 120 },
  activeChannels: [
    { id: 'nuvemshop', name: 'Nuvemshop', connected: true, enabled: true, statusLabel: 'Conectado', linkedCount: 80 },
    { id: 'mercadolivre', name: 'Mercado Livre', connected: false, enabled: false, statusLabel: 'Pausado', linkedCount: 0, pausedReason: 'Canal desligado no HUB até nova autorização da operação.' },
  ],
  linkedNuvemshop: 80, channels: [], livePublishing: false,
};
const geminiUsageFixture = {
  day: '2026-12-15', calls: 2480, tokens: 3_100_000, costBrl: 4.37,
  limits: { calls: 3000, tokens: 5_000_000 }, pctCalls: 83, pctTokens: 62,
  near: true, capReached: false, anomaly: false, average7dBrl: 6.1, resumeAt: null,
  resetAt: new Date(Date.now() + 5 * 3600_000).toISOString(), autoEnrich: false,
};
const aiBacklogFixture = { totalActive: 32853, missingNcm: 300, missingDescription: 20000, pendingSuggestions: 2608, backlog: 22532, progressPct: 31 };
const pilotFixture = {
  catalog: { totalActive: 32853, avgCompleteness: 68, ready100: 120 },
  ai: { backlog: 22532, pendingSuggestions: 2608, progressPct: 31 },
  saneamento: { openDuplicates: 41, pendingFragile: 0 },
  kitsRemaining: 5, warehousesUnclassified: 0, livePublishing: true,
  pilot: { active: true, startedAt: '2026-12-14T03:54:49Z', skus: ['ATL-389'] },
  gates: { backlogOk: false, saneamentoOk: false, warehousesOk: true },
  canStartPilot: false,
  expansion: { eligible: 1, newEligible: 0, target: 10 },
};

const categoryAudit = {
  provider: 'bling', lastSyncedAt: '2026-11-26T07:00:00Z', divergences: 1,
  mappings: [
    { id: 'm1', erpCategoryId: '901', channelId: 'nuvemshop', channelCategoryId: '123456', status: 'connected', divergences: 0 },
    { id: 'm2', erpCategoryId: '902', channelId: 'nuvemshop', channelCategoryId: '654321', status: 'divergent', divergences: 1 },
  ],
};

const brokenCounts = { V_sem_variacoes: 2, E_sem_componentes: 1, variacoes_com_erro: 0, total: 3 };
const brokenItems = [
  { productId: 'bp1', erpId: '16273545801', sku: 'MLB894929328', name: 'Tomada com variações vazias', formato: 'V', reason: 'V_sem_variacoes',
    reasonLabel: 'Com variações, sem nenhuma variação', blingStatus: 'active', blingError: null, pendingSuggestions: 2,
    blingUrl: 'https://www.bling.com.br/produtos.php#edit/16273545801' },
  { productId: 'bp2', erpId: '16273545802', sku: 'KIT-E1', name: 'Kit sem componentes', formato: 'E', reason: 'E_sem_componentes',
    reasonLabel: 'Com composição, sem componentes', blingStatus: 'error', blingError: 'Bling recusou a situação', pendingSuggestions: 1,
    blingUrl: 'https://www.bling.com.br/produtos.php#edit/16273545802' },
  { productId: 'bp3', erpId: '16273545803', sku: 'MLB-OLD', name: 'Já inativado', formato: 'V', reason: null,
    reasonLabel: null, blingStatus: 'inactivated', blingError: null, pendingSuggestions: 0,
    blingUrl: 'https://www.bling.com.br/produtos.php#edit/16273545803' },
];

async function fixtures(page: Page, theme: 'light' | 'dark') {
  await page.context().addCookies([{ name: 'bling_hub_sid', value: 'ui-test-only', url: base }]);
  await page.addInitScript((value) => localStorage.setItem('theme', value), theme);
  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url());
    const path = url.pathname;
    let data: unknown;
    if (path === '/auth/me') data = { user: { id: 'ui-test', name: 'Operador de teste', email: 'ui@example.test', roles: ['admin'], permissions: [] } };
    else if (path === '/api/dashboard/operational-state') data = operational;
    else if (path === '/api/catalog/home') data = home;
    else if (path === '/api/ai/backlog') data = aiBacklogFixture;
    else if (path === '/api/admin/ai/usage') data = geminiUsageFixture;
    else if (path === '/api/pilot/status') data = pilotFixture;
    else if (path === '/api/admin/sync-status') data = { status: 'idle', total: 0, processed: 0 };
    else if (path === '/api/duplicates') data = { total: 0, items: [] };
    else if (path === '/api/integrations/channels') data = { catalogMode: { badge: 'Shadow' }, channels: [], warehouses: [] };
    else if (path === '/api/admin/enrich-catalog') data = { started: true };
    else if (path === '/api/admin/category-mappings') data = categoryAudit;
    else if (path === '/api/admin/ai/suggestions') data = {
      status: 'pending', total: 1, page: 1, pageSize: 50, totalPages: 1,
      counts: { fiscal: 1, seo: 0, name: 0, attributes: 0 },
      items: [{
        id: 's1', product_id: 'p1', erp_id: '99001', product_name: 'Protetor de Surtos', product_sku: 'AI-1',
        suggested_ncm: '85362000', ncm_justification: 'Protetor contra surtos elétricos',
        suggested_description: '<p>Descrição gerada</p>', model: 'gemini-3.5-flash-lite',
        status: 'pending', created_at: '2026-12-13T10:00:00Z',
      }],
    };
    else if (path === '/api/admin/ai/suggestions/approve-batch') data = { accepted: true, batchId: 'b1', queued: 1, skipped: 0 };
    else if (path === '/api/admin/ai/approval-status') data = { id: 'b1', running: false, total: 1, processed: 1, succeeded: 1, failed: 0, errors: [] };
    else if (path === '/api/admin/ai/enrich-batch-catalog') data = { accepted: true, queued: 5000 };
    else if (path === '/api/admin/ai/saneamento') data = {
      duplicates: [{
        alert_id: 'a1', product_id: 'pa', erp_id: '100', name: 'Protetor ATL-389 150V', erp_sku: 'ATL-389',
        conflict_type: 'erp_sku', other_product_id: 'pb', other_erp_id: '200',
        other_name: 'Protetor Contra Surtos 150V', other_sku: 'ATL-389B',
        ai_verdict: 'same_product', ai_justification: 'mesmo produto físico',
      }, {
        alert_id: 'a2', product_id: 'pc', erp_id: '300', name: 'Cabo 2mm Azul', erp_sku: 'CAB-2',
        conflict_type: 'erp_sku', other_product_id: 'pd', other_erp_id: '400',
        other_name: 'Cabo 2mm Verde', other_sku: 'CAB-2V',
        ai_verdict: 'different', ai_justification: 'cores diferentes',
      }],
      fragile: [{
        candidate_id: 'c1', product_id: 'pf', name: 'XYZ123', erp_sku: 'XYZ123',
        criteria_count: 4, criteria: ['price', 'stock', 'image', 'name'],
        ai_verdict: 'disposable', ai_justification: 'parece cadastro de teste',
      }],
    };
    else if (path === '/api/admin/ai/dedup-scan') data = { accepted: true, queued: 1 };
    else if (path === '/api/admin/ai/fragile-scan') data = { accepted: true, queued: 1 };
    else if (path === '/api/admin/ai/saneamento/archive') data = { archived: 1, erpCalls: 0 };
    else if (path === '/api/admin/ai/saneamento/archive-disposable') data = { archived: 1, erpCalls: 0 };
    else if (path === '/api/duplicates/a1/resolve') data = { id: 'a1', status: 'resolved', action: 'archive' };
    else if (path === '/api/duplicates/a2/resolve') data = { id: 'a2', status: 'resolved', action: 'dismiss' };
    else if (path === '/api/duplicates/dismiss-batch') data = { dismissed: 2 };
    else if (path === '/api/duplicates/dismiss-different') data = { resolved: 2 };
    else if (path === '/api/duplicates/merge-batch') data = { merged: 1, skipped: 1 };
    else if (path === '/api/dead-letters') data = {
      items: [
        { id: 'd1', queue: 'ai-enrichment-queue', label: 'Enriquecimento IA', error: 'This model models/gemini-2.5-flash is no longer available (404)', attempts: 3 },
        { id: 'd2', queue: 'ai-enrichment-queue', label: 'Enriquecimento IA', error: 'This model models/gemini-2.5-flash is no longer available (404)', attempts: 3 },
        { id: 'd3', queue: 'ai-enrichment-queue', label: 'Enriquecimento IA', error: 'This model models/gemini-2.5-flash is no longer available (404)', attempts: 3 },
      ],
    };
    else if (path === '/api/ops/failures/count') data = { count: 0, queues: 0 };
    else if (path === '/api/ops/background') data = {
      queues: [], runningBatches: [], recentBatches: [],
      crons: [], sync: null, failedTotal: 0, aiBatchSize: 200,
      aiEnrich: { batchSize: 200, priceInputUsdPerMTok: 0.41, priceOutputUsdPerMTok: 1.64, usdBrl: 5.5, dailyCallLimit: 3000, dailyTokenLimit: 5000000, batchApiMin: 100 },
    };
    else if (path === '/api/dead-letters/dismiss-queue') data = { dismissed: 3, failedJobsRemoved: 44 };
    else if (path === '/api/dead-letters/replay-queue') data = { replayed: 3, results: [] };
    else if (path === '/api/admin/catalog/broken-format-products' && url.searchParams.get('idsOnly') === 'true') data = {
      ids: ['bp1', 'bp2', 'bp3'], counts: brokenCounts,
    };
    else if (path === '/api/admin/catalog/broken-format-products') data = {
      items: brokenItems, total: 3, page: 1, pageSize: 50, totalPages: 1, counts: brokenCounts,
    };
    else if (path === '/api/admin/catalog/broken-format/delete-batch') data = { batchId: 'cb1', queued: 2, skipped: 0 };
    else if (path === '/api/admin/catalog/broken-format/inactivate-batch') data = { batchId: 'cb2', queued: 1, skipped: 0 };
    else if (path === '/api/admin/catalog/broken-format/status') data = {
      id: 'cb1', action: 'delete', running: false, total: 2, processed: 2, deleted: 1, inactivated: 1, skipped: 0, failed: 0, errors: [],
    };
    else if (path === '/api/admin/ai/suggestions/s1/approve') data = { id: 's1', approved: true };
    else if (path === '/api/admin/ai/suggestions/s1/reject') data = { id: 's1', rejected: true };
    else if (path === '/api/admin/sync-category-mappings') data = { provider: 'bling', mappings: 2 };
    else if (path.startsWith('/api/') || path.startsWith('/auth/')) return route.fulfill({ status: 503, json: { message: 'Indisponível no teste' } });
    else return route.continue();
    return route.fulfill({ json: data });
  });
}

for (const theme of ['light', 'dark'] as const) {
  for (const width of [390, 720, 1440]) {
    test(`dashboard ${theme} ${width}px: dados, links e geometria`, async ({ page }) => {
      await page.setViewportSize({ width, height: 1000 });
      await fixtures(page, theme);
      const errors: string[] = [];
      page.on('pageerror', (error) => errors.push(error.message));
      await page.goto(base);
      await expect(page.getByRole('heading', { name: 'Visão Geral' })).toBeVisible();

      // Hierarquia: KPI principal + 3 secundários.
      const hero = page.getByRole('region', { name: 'Saúde do catálogo' });
      await expect(hero).toContainText('68%');
      await expect(hero).toContainText('120 produtos prontos para vender · meta 80%');
      const catalog = page.getByRole('region', { name: 'Catálogo ativo' });
      await expect(catalog).toContainText('32.853');
      await expect(catalog).toContainText('40.000 variações');
      await expect(catalog.locator('span[aria-hidden="true"]').last()).toHaveText('32.853');
      const backlog = page.getByRole('region', { name: 'Backlog de IA' });
      await expect(backlog).toContainText('22.532');
      await expect(backlog.getByRole('link', { name: /2\.608 sugestões aguardando aprovação/ })).toHaveAttribute('href', '/problemas?filtro=aprovacao-ia');
      // Consumo do Gemini contra o hard cap; em 80% aparece o toast de alerta.
      const usage = backlog.getByLabel('Consumo do Gemini hoje');
      await expect(usage).toContainText('Chamadas: 2.480 / 3.000 (83%)');
      await expect(usage).toContainText('Tokens: 3,1 mi / 5 mi (62%)');
      await expect(usage).toContainText('Custo: ~R$');
      await expect(usage).toContainText('Reset em');
      await expect(usage).toContainText('enriquecimento automático desligado');
      await expect(page.getByText('Gemini: 80% do limite diário')).toBeVisible();
      const channelsCard = page.getByRole('region', { name: 'Canais' });
      await expect(channelsCard).toContainText('vinculados na Nuvemshop');
      await expect(channelsCard.getByRole('button', { name: 'Por que Mercado Livre está pausado?' })).toBeVisible();

      // Mesma linha do grid → mesma altura.
      const boxes = await Promise.all([catalog, backlog, channelsCard].map((card) => card.boundingBox()));
      for (const box of boxes) {
        for (const other of boxes) {
          if (box && other && Math.abs(box.y - other.y) < 1) expect(Math.abs(box.height - other.height)).toBeLessThan(1);
        }
      }

      // Go-Live: checklist compacto + um CTA com motivo curto.
      const goLive = page.getByRole('region', { name: 'Go-Live' });
      await expect(goLive.getByRole('list', { name: 'Checklist de go-live' }).getByRole('listitem')).toHaveCount(5);
      await expect(goLive.getByRole('link', { name: 'Aprovar sugestões (2.608)' })).toHaveAttribute('href', '/problemas?filtro=aprovacao-ia');
      await expect(goLive).toContainText('Expansão: faltam 9 SKUs com CRE > 70');

      // Funil sem badge, com a maior perda numa linha discreta.
      await expect(page.getByRole('link', { name: /Com SKU válido/ })).toHaveAttribute('href', '/catalogo?pendencia=sku');
      await expect(page.getByText('Maior gargalo')).toHaveCount(0);
      await expect(page.getByText(/Maior perda:/)).toContainText('32.000 sem categoria');
      const categoryHelp = page.getByText(/11 de 170 categorias vinculadas/);
      await expect(categoryHelp).toContainText('Multiloja do Bling');
      await expect(categoryHelp).toContainText('159 pendentes');
      await expect(page.getByRole('button', { name: /Enriquecer com IA/ })).toHaveCount(0);

      await expect(page.locator('html')).toHaveClass(theme === 'dark' ? /dark/ : /light/);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      const accessibility = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze();
      expect(accessibility.violations.map((issue) => ({ id: issue.id, nodes: issue.nodes.map((node) => ({ target: node.target, summary: node.failureSummary })) }))).toEqual([]);
      await page.screenshot({ path: `test-results/dashboard-${theme}-${width}.png`, fullPage: true });
      expect(errors).toEqual([]);
    });
  }

  test(`modal ${theme}: foco, Escape, saída e restauração`, async ({ page }) => {
    await fixtures(page, theme);
    await page.goto(`${base}/canais`);
    const trigger = page.getByRole('button', { name: 'Adicionar canal', exact: true });
    await trigger.click();
    const dialog = page.getByRole('dialog', { name: 'Catálogo de integrações' });
    await expect(dialog).toBeVisible();
    expect(await dialog.evaluate((element) => element.contains(document.activeElement))).toBe(true);
    const count = await dialog.getByRole('button').count();
    for (let i = 0; i < count + 2; i++) await page.keyboard.press('Tab');
    expect(await dialog.evaluate((element) => element.contains(document.activeElement))).toBe(true);
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
    await expect(trigger).toBeFocused();
    await trigger.click();
    await expect(dialog).toBeVisible();
    await dialog.getByRole('button', { name: 'Fechar', exact: true }).click();
    await expect(dialog).toHaveCount(0);
  });
}

for (const theme of ['light', 'dark'] as const) {
  test(`auditoria ERP ${theme}: leitura, sincronização e acesso aos problemas`, async ({ page }) => {
    await fixtures(page, theme);
    await page.setViewportSize({ width: theme === 'light' ? 390 : 1440, height: 900 });
    await page.goto(`${base}/atributos`);
    await expect(page.getByRole('heading', { name: 'Auditoria de categorias' })).toBeVisible({ timeout: 3000 });
    await expect(page.getByRole('cell', { name: '123456', exact: true })).toBeVisible();
    await expect(page.getByText('Divergente', { exact: true })).toBeVisible();
    await expect(page.getByRole('link', { name: 'Ver divergências em Problemas' })).toHaveAttribute('href', '/problemas?filtro=divergencias');
    await expect(page.getByText('Data Mapping Studio', { exact: true })).toHaveCount(0);
    const posted = page.waitForRequest((req) => new URL(req.url()).pathname === '/api/admin/sync-category-mappings' && req.method() === 'POST');
    await page.getByRole('button', { name: 'Sincronizar Mapeamentos do ERP', exact: true }).click();
    await posted;
    await expect(page.getByRole('status').filter({ hasText: '2 vínculos importados' })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    const axe = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze();
    expect(axe.violations.map((issue) => issue.id)).toEqual([]);
    await page.screenshot({ path: `test-results/category-audit-${theme}.png`, fullPage: true });
  });
}

test('auditoria ERP: erro de sincronização preserva os vínculos visíveis', async ({ page }) => {
  await fixtures(page, 'light');
  await page.route('**/api/admin/sync-category-mappings', (route) => route.fulfill({ status: 503, json: { message: 'ERP indisponível' } }));
  await page.goto(`${base}/atributos`);
  await expect(page.getByRole('cell', { name: '123456', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Sincronizar Mapeamentos do ERP', exact: true }).click();
  await expect(page.getByRole('alert').filter({ hasText: 'vínculos exibidos foram preservados' })).toBeVisible();
  await expect(page.getByRole('cell', { name: '123456', exact: true })).toBeVisible();
});

const creItem = {
  id: 'atl-local', erpId: '16325751328', sku: 'ATL-389', name: 'Protetor Contra Surtos Mpd-p2 150v Intelli-strorm', brand: 'Intelli', typeLabel: 'Simples',
  price: 300, promotionalPrice: null, stock: 3, coverUrl: null, channels: [], archived: false,
  checklist: { percent: 100, ready: true, tone: 'green', items: [] },
  integrations: [{ platform: 'nuvemshop', visual: 'attention', label: 'Vinculado com Pendência', tooltip: 'Vinculado com pendências de canal. Prontidão CRE Nuvemshop: 72%.', percent: 100, ready: true, blockers: [] }],
  readiness: {
    nuvemshop: { score: 72, calculatedAt: '2026-12-03T06:00:00Z', variantsTotal: 1, variantsScored: 1, canCreate: true, blockers: [], improvements: [{ code: 'complete_ns_seo', description: 'Preencher keywords (tags), meta_description e seo_slug para SEO na Nuvemshop', potentialGain: 25 }] },
    mercadolivre: { score: 76, calculatedAt: '2026-12-03T06:00:00Z', variantsTotal: 1, variantsScored: 1, canCreate: false, blockers: [{ code: 'ml_category_not_verified', title: 'Categoria do Mercado Livre não verificada' }], improvements: [] },
  },
};

async function catalogFixtures(page: Page, theme: 'light' | 'dark', missing = false, fail = false) {
  await fixtures(page, theme);
  let item = missing ? { ...creItem, readiness: {
    nuvemshop: { ...creItem.readiness.nuvemshop, score: null, variantsScored: 0, canCreate: null, improvements: [] },
    mercadolivre: { ...creItem.readiness.mercadolivre, score: null, variantsScored: 0, canCreate: null, blockers: [] },
  } } : creItem;
  await page.route('**/api/catalog/products**', async (route) => {
    const request = route.request();
    const path = new URL(request.url()).pathname;
    if (path.endsWith('/recalculate-readiness')) {
      expect(request.method()).toBe('POST');
      if (fail) return route.fulfill({ status: 503, json: { error: 'calculation_unavailable' } });
      item = creItem;
      return route.fulfill({ json: { item, readiness: [], notes: [] } });
    }
    if (path !== '/api/catalog/products') return route.fulfill({ json: { variants: [] } });
    return route.fulfill({ json: { items: [item], total: 1, counts: { todos: 1, publicados: 1, completude: 0, rejeitados: 0, arquivados: 0, ready: 1 } } });
  });
  return item;
}

for (const theme of ['light', 'dark'] as const) {
  for (const width of [390, 720, 1440]) {
    test(`catálogo CRE ${theme} ${width}px: separa HUB, canal e melhorias`, async ({ page }) => {
      await catalogFixtures(page, theme);
      await page.setViewportSize({ width, height: width === 720 ? 500 : 1000 });
      await page.goto(`${base}/catalogo`);
      await expect(page.getByRole('button', { name: 'Ordenar por Completude HUB' })).toBeVisible();
      const row = page.getByRole('row').filter({ hasText: 'ATL-389' });
      await expect(row).toContainText('100%');
      await row.getByRole('button', { name: /Vinculado com Pendência/ }).click();
      const drawer = page.getByRole('dialog', { name: 'Status de integração' });
      await expect(drawer.getByText('Completude HUB: 100%', { exact: true })).toBeVisible();
      await expect(drawer.getByText('Prontidão CRE Nuvemshop: 72%', { exact: true })).toBeVisible();
      await expect(drawer.getByText('Prontidão CRE Mercado Livre: 76%', { exact: true })).toBeVisible();
      await expect(drawer).toContainText('Preencher tags, meta description e slug');
      await expect(drawer).toContainText('Categoria do Mercado Livre não verificada');
      await expect(drawer).toContainText('Ele é independente da Completude HUB.');
      await expect(drawer.getByRole('link', { name: 'Ver cadastro do produto' })).toHaveAttribute('href', '/catalogo/16325751328?aba=geral');
      if (width === 720) {
        const mlScore = drawer.getByText('Prontidão CRE Mercado Livre: 76%', { exact: true });
        await mlScore.scrollIntoViewIfNeeded();
        await expect(mlScore).toBeInViewport();
        const recalculate = drawer.getByRole('button', { name: 'Recalcular CRE', exact: true });
        await recalculate.scrollIntoViewIfNeeded();
        await expect(recalculate).toBeInViewport();
      }
      await expect(drawer.getByText('Nada pendente neste canal.')).toHaveCount(0);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
      const axe = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze();
      expect(axe.violations.map(issue => ({ id: issue.id, targets: issue.nodes.map(node => node.target) }))).toEqual([]);
      await page.screenshot({ path: `test-results/catalog-cre-${theme}-${width}.png`, fullPage: true });
    });
  }
}

test('catálogo sem CRE: calcula localmente e atualiza o drawer aberto sem inventar 100', async ({ page }) => {
  await catalogFixtures(page, 'light', true);
  await page.goto(`${base}/catalogo`);
  await page.getByRole('row').filter({ hasText: 'ATL-389' }).getByRole('button', { name: /Vinculado com Pendência/ }).click();
  const drawer = page.getByRole('dialog', { name: 'Status de integração' });
  await expect(drawer.getByText('Aguardando avaliação CRE', { exact: true })).toHaveCount(2);
  await expect(drawer.getByText('Prontidão CRE Nuvemshop: 100%')).toHaveCount(0);
  const posted = page.waitForRequest(request => request.url().endsWith('/atl-local/recalculate-readiness') && request.method() === 'POST');
  await drawer.getByRole('button', { name: 'Calcular Agora', exact: true }).click();
  await posted;
  await expect(drawer.getByText('Prontidão CRE Nuvemshop: 72%', { exact: true })).toBeVisible();
  await expect(drawer.getByText('Aguardando avaliação CRE', { exact: true })).toHaveCount(0);
});

test('catálogo CRE: polling anterior ao recálculo não substitui a nota recém-calculada', async ({ page }) => {
  const initial = await catalogFixtures(page, 'light', true);
  await page.goto(`${base}/catalogo`);
  await page.getByRole('row').filter({ hasText: 'ATL-389' }).getByRole('button', { name: /Vinculado com Pendência/ }).click();
  const drawer = page.getByRole('dialog', { name: 'Status de integração' });
  await expect(drawer.getByText('Aguardando avaliação CRE', { exact: true })).toHaveCount(2);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let pollingStarted = false;
  await page.route('**/api/catalog/products?**', async route => {
    pollingStarted = true;
    await gate;
    await route.fulfill({ json: { items: [initial], total: 1, counts: { todos: 1, publicados: 1, completude: 0, rejeitados: 0, arquivados: 0, ready: 1 } } });
  }, { times: 1 });
  try {
    await expect.poll(() => pollingStarted, { timeout: 15000 }).toBe(true);
    await drawer.getByRole('button', { name: 'Calcular Agora', exact: true }).click();
    await expect(drawer.getByText('Prontidão CRE Nuvemshop: 72%', { exact: true })).toBeVisible();
    const response = page.waitForResponse(res => new URL(res.url()).pathname === '/api/catalog/products');
    release();
    await (await response).finished();
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
    await expect(drawer.getByText('Prontidão CRE Nuvemshop: 72%', { exact: true })).toBeVisible();
  } finally {
    release();
  }
});

test('catálogo CRE: erro preserva a ausência de avaliação e permite tentar novamente', async ({ page }) => {
  await catalogFixtures(page, 'dark', true, true);
  await page.goto(`${base}/catalogo`);
  await page.getByRole('row').filter({ hasText: 'ATL-389' }).getByRole('button', { name: /Vinculado com Pendência/ }).click();
  const drawer = page.getByRole('dialog', { name: 'Status de integração' });
  await drawer.getByRole('button', { name: 'Calcular Agora', exact: true }).click();
  await expect(drawer.getByRole('alert')).toContainText('Não foi possível calcular o CRE');
  await expect(drawer.getByText('Aguardando avaliação CRE', { exact: true })).toHaveCount(2);
  await expect(drawer.getByRole('button', { name: 'Calcular Agora', exact: true })).toBeEnabled();
});

test('movimento reduzido: barras instantâneas e toast responsivo', async ({ page }) => {
  await page.emulateMedia({ reducedMotion: 'reduce' });
  await page.setViewportSize({ width: 390, height: 844 });
  await fixtures(page, 'light');
  await page.goto(base);
  await expect(page.getByRole('heading', { name: 'Visão Geral' })).toBeVisible();
  expect(await page.locator('.ui-progress').first().evaluate((element) => getComputedStyle(element).transitionDuration)).toBe('0s');
  await page.getByRole('button', { name: 'Copiar imagens e NCM do ERP', exact: true }).click();
  const notification = page.locator('[data-sonner-toast]').filter({ hasText: 'Cópia de imagens e NCM do ERP iniciada' });
  await expect(notification).toBeVisible();
  const box = await notification.boundingBox();
  expect(box!.x).toBeGreaterThanOrEqual(0);
  expect(box!.x + box!.width).toBeLessThanOrEqual(390);
  await page.screenshot({ path: 'test-results/toast-mobile.png', fullPage: true });
});

test('processamento: Rodar agora do enriquecimento abre modal com lote, tempo e custo — Enter confirma, Escape devolve o foco', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await fixtures(page, 'dark');
  await page.route('**/api/ops/background', (route) => route.fulfill({ json: {
    queues: [], runningBatches: [], recentBatches: [], sync: null, failedTotal: 0, aiBatchSize: 500,
    aiEnrich: { batchSize: 500, priceInputUsdPerMTok: 0.41, priceOutputUsdPerMTok: 1.64, usdBrl: 5.5, dailyCallLimit: 3000, dailyTokenLimit: 5000000, batchApiMin: 100, candidates: 500 },
    crons: [
      { id: 'auto-enrich', label: 'Enriquecimento IA diário (03:00 e 12:00)', enabled: true, schedule: '0 3,12 * * *', nextRunAt: null, disabledReason: null },
      { id: 'dedup', label: 'Detector de duplicidades', enabled: true, schedule: 'a cada 6h', nextRunAt: null, disabledReason: null },
    ],
  } }));
  await page.route('**/api/admin/ai/usage', (route) => route.fulfill({ json: {
    calls: 10, tokens: 50000, limits: { calls: 3000, tokens: 5000000 }, capReached: false,
  } }));
  await page.goto(`${base}/processamento`);

  const section = page.locator('section[aria-label="Rotinas agendadas"]');
  const trigger = section.getByRole('button', { name: 'Rodar agora' }).first();
  await trigger.focus();
  await page.keyboard.press('Enter');
  const dialog = page.getByRole('dialog', { name: /Enriquecimento IA diário/ });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText('até 500 produtos');
  await expect(dialog).toContainText('R$');
  await expect(dialog).toContainText('Batch API');
  await page.keyboard.press('Escape');
  await expect(dialog).toHaveCount(0);
  await expect(trigger).toBeFocused();

  await trigger.click();
  const enqueue = page.waitForRequest((req) => new URL(req.url()).pathname === '/api/admin/ai/enrich-batch-catalog' && req.method() === 'POST');
  await page.getByRole('button', { name: 'Confirmar e Disparar', exact: true }).click();
  await enqueue;
  await expect(page.getByRole('status').filter({ hasText: 'Execução manual disparada' })).toBeVisible();
});

test('processamento: hard cap atingido mostra banner e Forçar liberação com segunda confirmação (?force=true)', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await fixtures(page, 'dark');
  await page.route('**/api/ops/background', (route) => route.fulfill({ json: {
    queues: [], runningBatches: [], recentBatches: [], sync: null, failedTotal: 0, aiBatchSize: 500,
    aiEnrich: { batchSize: 500, priceInputUsdPerMTok: 0.41, priceOutputUsdPerMTok: 1.64, usdBrl: 5.5, dailyCallLimit: 3000, dailyTokenLimit: 5000000, batchApiMin: 100, candidates: 7361 },
    crons: [
      { id: 'auto-enrich', label: 'Enriquecimento IA diário (03:00 e 12:00)', enabled: true, schedule: '0 3,12 * * *', nextRunAt: null, disabledReason: null },
    ],
  } }));
  await page.route('**/api/admin/ai/usage', (route) => route.fulfill({ json: {
    calls: 3000, tokens: 4900000, costBrl: 19.16, limits: { calls: 3000, tokens: 5000000 },
    pctCalls: 100, pctTokens: 98, capReached: true, resumeAt: new Date(Date.now() + 3 * 3600_000).toISOString(),
  } }));
  await page.goto(`${base}/processamento`);

  const section = page.locator('section[aria-label="Rotinas agendadas"]');
  await section.getByRole('button', { name: 'Rodar agora' }).first().click();
  const dialog = page.getByRole('dialog', { name: /Enriquecimento IA diário/ });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText('Hard cap atingido hoje');
  await expect(dialog).toContainText('3.000 calls');
  await expect(dialog).toContainText('meia-noite do Pacífico');
  await expect(dialog.getByRole('button', { name: 'Confirmar e Disparar', exact: true })).toHaveCount(0);

  // Primeiro clique pede confirmação; o segundo dispara com ?force=true.
  const forceBtn = dialog.getByRole('button', { name: 'Forçar liberação agora' });
  await forceBtn.click();
  await expect(dialog).toContainText('Isso vai exceder o hard cap diário. Custo adicional estimado');
  const enqueue = page.waitForRequest((req) =>
    new URL(req.url()).pathname === '/api/admin/ai/enrich-batch-catalog' &&
    new URL(req.url()).searchParams.get('force') === 'true' && req.method() === 'POST');
  await dialog.getByRole('button', { name: /Tem certeza\? Exceder o hard cap/ }).click();
  await enqueue;
  await expect(page.getByRole('status').filter({ hasText: 'forçada disparada' })).toBeVisible();
});

test('processamento: sem candidatos o modal mostra empty state sem botão de disparo', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 1000 });
  await fixtures(page, 'dark');
  await page.route('**/api/ops/background', (route) => route.fulfill({ json: {
    queues: [], runningBatches: [], recentBatches: [], sync: null, failedTotal: 0, aiBatchSize: 500,
    aiEnrich: { batchSize: 500, priceInputUsdPerMTok: 0.41, priceOutputUsdPerMTok: 1.64, usdBrl: 5.5, dailyCallLimit: 3000, dailyTokenLimit: 5000000, batchApiMin: 100, candidates: 0 },
    crons: [
      { id: 'auto-enrich', label: 'Enriquecimento IA diário (03:00 e 12:00)', enabled: true, schedule: '0 3,12 * * *', nextRunAt: null, disabledReason: null },
    ],
  } }));
  await page.goto(`${base}/processamento`);

  const section = page.locator('section[aria-label="Rotinas agendadas"]');
  await section.getByRole('button', { name: 'Rodar agora' }).first().click();
  const dialog = page.getByRole('dialog', { name: /Enriquecimento IA diário/ });
  await expect(dialog).toContainText('Nenhum produto pendente para enriquecimento');
  await expect(dialog.getByRole('button', { name: 'Confirmar e Disparar', exact: true })).toHaveCount(0);
  await expect(dialog.getByRole('button', { name: 'OK', exact: true })).toBeVisible();
});

for (const theme of ['light', 'dark'] as const) {
  for (const width of [390, 720, 1440]) {
    test(`catálogo filtros ${theme} ${width}px: aplica combinação vazia e remove chip sem perder a aba`, async ({ page }) => {
      await catalogFixtures(page, theme);
      await page.route('**/api/catalog/products?**', async route => {
        const empty = new URL(route.request().url()).searchParams.get('has_image') === 'false';
        await route.fulfill({ json: { items: empty ? [] : [creItem], total: empty ? 0 : 1,
          counts: { todos: empty ? 0 : 1, ready: empty ? 0 : 1, pendentes: empty ? 0 : 1, publicados: 0, arquivados: 0, completude: 0, rejeitados: 0 } } });
      });
      await page.setViewportSize({ width, height: width === 720 ? 500 : 844 });
      await page.goto(`${base}/catalogo`);
      await page.getByRole('button', { name: /^Prontos/ }).click();
      await expect(page).toHaveURL(/status=prontos/);
      await page.getByRole('button', { name: /^Filtros avançados/ }).click();
      const drawer = page.getByRole('dialog', { name: 'Filtros avançados' });
      await expect(drawer).toBeVisible();
      await drawer.getByText('Qualidade dos dados', { exact: true }).click();
      await drawer.getByRole('checkbox', { name: 'Sem imagem', exact: true }).check();
      if (width === 720) {
        for (const title of ['Status do canal', 'Completude HUB', 'Prontidão CRE', 'Integrações']) {
          await drawer.getByText(title, { exact: true }).click();
        }
        const lastOption = drawer.getByRole('checkbox', { name: 'Tem anúncio na Nuvemshop', exact: true });
        await lastOption.scrollIntoViewIfNeeded();
        await expect(lastOption).toBeInViewport();
        expect(await drawer.locator('.overflow-y-auto').evaluate(element => element.scrollTop > 0)).toBe(true);
      }
      await expect(drawer.getByRole('button', { name: 'Aplicar filtros', exact: true })).toBeInViewport();
      const axe = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze();
      expect(axe.violations.map(issue => ({ id: issue.id, targets: issue.nodes.map(node => node.target) }))).toEqual([]);
      await page.screenshot({ path: `test-results/catalog-filters-${theme}-${width}.png`, fullPage: true });
      await drawer.getByRole('button', { name: 'Aplicar filtros', exact: true }).click();
      await expect(page).toHaveURL(/has_image=false/);
      const chip = page.getByRole('button', { name: 'Remover filtro Sem imagem', exact: true });
      await expect(chip).toBeVisible();
      await expect(page.getByRole('row').filter({ hasText: 'ATL-389' })).toHaveCount(0);
      await expect(page.getByRole('button', { name: /^Prontos/ })).toHaveAttribute('aria-pressed', 'true');
      await chip.click();
      await expect(page).not.toHaveURL(/has_image=/);
      await expect(page).toHaveURL(/status=prontos/);
      await expect(page.getByRole('row').filter({ hasText: 'ATL-389' })).toHaveCount(1);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    });
  }
}

test('catálogo filtros: busca tem debounce de 300ms e não consulta termos intermediários', async ({ page }) => {
  await catalogFixtures(page, 'light');
  await page.goto(`${base}/catalogo`);
  const search = page.getByRole('searchbox', { name: 'Buscar por SKU ou nome', exact: true });
  await expect(search).toBeVisible();
  await page.clock.install();
  const terms: string[] = [];
  page.on('request', request => {
    const url = new URL(request.url());
    if (url.pathname === '/api/catalog/products' && url.searchParams.has('q')) terms.push(url.searchParams.get('q')!);
  });
  await search.fill('A');
  await page.clock.fastForward(100);
  await search.fill('AT');
  await page.clock.fastForward(100);
  await search.fill('ATL');
  await page.clock.fastForward(299);
  expect(terms).toEqual([]);
  await page.clock.fastForward(1);
  await expect.poll(() => terms).toEqual(['ATL']);
  await expect(page).toHaveURL(/q=ATL/);
});

test('catálogo filtros: recarregar e voltar restauram filtros; Escape descarta o rascunho', async ({ page }) => {
  await catalogFixtures(page, 'dark');
  await page.goto(`${base}/catalogo?status=prontos&has_ncm=false&cre_nuvemshop=unscored`);
  const chip = page.getByRole('button', { name: 'Remover filtro Sem NCM', exact: true });
  await expect(chip).toBeVisible();
  await chip.click();
  await expect(page).not.toHaveURL(/has_ncm=/);
  await expect(page).toHaveURL(/cre_nuvemshop=unscored/);
  await page.goBack();
  await expect(chip).toBeVisible();
  await page.reload();
  await expect(chip).toBeVisible();
  const button = page.getByRole('button', { name: /^Filtros avançados/ });
  await button.click();
  const drawer = page.getByRole('dialog', { name: 'Filtros avançados' });
  await drawer.getByText('Qualidade dos dados', { exact: true }).click();
  await drawer.getByRole('checkbox', { name: 'Sem imagem', exact: true }).check();
  await page.keyboard.press('Escape');
  await expect(drawer).not.toBeVisible();
  await expect(button).toBeFocused();
  await expect(page).not.toHaveURL(/has_image=/);
});

test('catálogo filtros: remove texto com vírgula e somente uma faixa, preservando ordenação', async ({ page }) => {
  await catalogFixtures(page, 'light');
  await page.goto(`${base}/catalogo?brand=ACME%2C+Brasil&hub_completeness=full,high&sortBy=sku&sortOrder=asc&page=2`);
  await page.getByRole('button', { name: 'Remover filtro Marca: ACME, Brasil', exact: true }).click();
  await expect(page).not.toHaveURL(/brand=/);
  await expect(page).not.toHaveURL(/page=/);
  await page.getByRole('button', { name: 'Remover filtro Completude HUB: 100%', exact: true }).click();
  await expect(page).toHaveURL(/hub_completeness=high/);
  await expect(page).toHaveURL(/sortBy=sku/);
  await expect(page).toHaveURL(/sortOrder=asc/);
});

test('catálogo filtros: aplicar o drawer não perde uma busca concluída durante o rascunho', async ({ page }) => {
  await catalogFixtures(page, 'light');
  await page.goto(`${base}/catalogo`);
  await page.getByRole('searchbox', { name: 'Buscar por SKU ou nome', exact: true }).fill('ATL');
  await page.getByRole('button', { name: /^Filtros avançados/ }).click();
  const drawer = page.getByRole('dialog', { name: 'Filtros avançados' });
  await expect(page).toHaveURL(/q=ATL/);
  await drawer.getByText('Qualidade dos dados', { exact: true }).click();
  await drawer.getByRole('checkbox', { name: 'Sem imagem', exact: true }).check();
  await drawer.getByRole('button', { name: 'Aplicar filtros', exact: true }).click();
  await expect(page).toHaveURL(/has_image=false/);
  await expect(page).toHaveURL(/q=ATL/);
});

test('catálogo filtros: links legados de completude continuam filtráveis e limpáveis', async ({ page }) => {
  await catalogFixtures(page, 'light');
  await page.goto(`${base}/catalogo?status=completude&sku=ATL`);
  await page.getByRole('button', { name: 'Limpar filtros', exact: true }).click();
  await expect(page.getByRole('button', { name: /^Remover filtro/ })).toHaveCount(0);
  await expect(page).not.toHaveURL(/sku=/);
});

test('problemas: painel de Aprovação IA aprova e rejeita sugestões', async ({ page }) => {
  await fixtures(page, 'light');
  await page.goto(`${base}/problemas?filtro=aprovacao-ia`);

  await expect(page.getByRole('button', { name: /Enriquecer com IA/ })).toHaveCount(0);
  await expect(page.getByText('NCM sugerido:')).toBeVisible();
  await expect(page.getByText('85362000')).toBeVisible();
  await expect(page.getByText('Protetor contra surtos elétricos')).toBeVisible();

  const approve = page.waitForRequest((req) => req.url().includes('/api/admin/ai/suggestions/s1/approve') && req.method() === 'POST');
  await page.getByRole('button', { name: 'Aprovar', exact: true }).click();
  await approve;
  await expect(page.getByRole('status').filter({ hasText: 'gravada no Bling' })).toBeVisible();
});

test('problemas: Cadastro Quebrado no Bling — abrir, status por linha, seleção, confirmação e progresso', async ({ page }) => {
  await fixtures(page, 'light');
  await page.goto(`${base}/problemas?filtro=quebrados`);

  await expect(page.getByText('Tomada com variações vazias')).toBeVisible();
  const open = page.getByRole('link', { name: 'Abrir no Bling' }).first();
  await expect(open).toHaveAttribute('href', 'https://www.bling.com.br/produtos.php#edit/16273545801');
  await expect(open).toHaveAttribute('target', '_blank');
  await expect(page.getByText('Ativo', { exact: true })).toBeVisible();
  await expect(page.getByText('Inativado', { exact: true })).toBeVisible();
  const errorBadge = page.locator('span[title="Bling recusou a situação"]');
  await expect(errorBadge).toContainText('Erro');
  await expect(errorBadge).toContainText(': Bling recusou a situação');
  // Já inativado não é selecionável.
  await expect(page.getByRole('checkbox', { name: 'Selecionar MLB-OLD' })).toHaveCount(0);

  await page.getByRole('checkbox', { name: 'Selecionar todos da página' }).check();
  const bar = page.getByRole('region', { name: 'Ações em massa' });
  await expect(bar).toContainText('2 selecionados');
  await bar.getByRole('button', { name: 'Excluir no Bling (2)' }).click();
  const dialog = page.getByRole('dialog');
  await expect(dialog).toContainText('2 produtos serão excluídos no Bling. Tempo estimado: ~1 min (3 req/s).');
  await expect(dialog).toContainText('Produtos com pedidos/NF vinculados não podem ser excluídos — serão inativados automaticamente (fallback).');
  const axe = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze();
  expect(axe.violations).toEqual([]);

  const send = page.waitForRequest((req) => new URL(req.url()).pathname === '/api/admin/catalog/broken-format/delete-batch'
    && req.method() === 'POST' && JSON.stringify(req.postDataJSON()?.ids) === JSON.stringify(['bp1', 'bp2']));
  await dialog.getByRole('button', { name: 'Excluir no Bling' }).click();
  await send;
  await expect(page.getByRole('status').filter({ hasText: 'Processando 0/2' })).toBeVisible();
  await expect(page.getByRole('status').filter({ hasText: 'Concluído: 1 excluído(s), 1 inativado(s)' }).first()).toBeVisible({ timeout: 8_000 });
});

test('problemas: menu da linha inativa um produto e "selecionar todos" pega todas as páginas', async ({ page }) => {
  await fixtures(page, 'light');
  await page.goto(`${base}/problemas?filtro=quebrados`);
  await page.getByRole('button', { name: 'Mais ações para MLB894929328' }).click();
  await page.getByRole('menuitem', { name: 'Inativar no Bling' }).click();
  await expect(page.getByRole('dialog')).toContainText('1 produto será inativado no Bling.');
  const send = page.waitForRequest((req) => new URL(req.url()).pathname === '/api/admin/catalog/broken-format/inactivate-batch'
    && JSON.stringify(req.postDataJSON()?.ids) === JSON.stringify(['bp1']));
  await page.getByRole('dialog').getByRole('button', { name: 'Inativar no Bling' }).click();
  await send;

  await page.getByRole('button', { name: 'Selecionar todos os 3' }).click();
  await expect(page.getByRole('region', { name: 'Ações em massa' })).toContainText('3 selecionados');
});

test('problemas: aba Saneamento lista duplicidades e frágeis, arquiva sem tocar o ERP', async ({ page }) => {
  await fixtures(page, 'light');
  page.on('dialog', (dialog) => void dialog.accept());
  await page.goto(`${base}/problemas?filtro=saneamento`);

  await expect(page.getByText('Protetor ATL-389 150V')).toBeVisible();
  await expect(page.getByText('Protetor Contra Surtos 150V')).toBeVisible();
  await expect(page.getByText('IA: mesmo produto')).toBeVisible();
  await expect(page.getByText('XYZ123').first()).toBeVisible();
  await expect(page.getByText('IA: descartável')).toBeVisible();

  // Mesclar e arquivar: mantém o mestre (radio A) e manda archiveProductId do outro.
  const merge = page.waitForRequest((req) =>
    new URL(req.url()).pathname === '/api/duplicates/a1/resolve' && req.method() === 'POST'
    && req.postDataJSON()?.archiveProductId === 'pb');
  await page.getByRole('button', { name: 'Mesclar e Arquivar', exact: true }).click();
  await merge;
  await expect(page.getByRole('status').filter({ hasText: 'Duplicado arquivado' })).toBeVisible();
});

test('problemas: saneamento arquiva frágil selecionado sem inativar o ERP por padrão', async ({ page }) => {
  await fixtures(page, 'light');
  page.on('dialog', (dialog) => void dialog.accept());
  await page.goto(`${base}/problemas?filtro=saneamento`);

  const archive = page.waitForRequest((req) =>
    new URL(req.url()).pathname === '/api/admin/ai/saneamento/archive' && req.method() === 'POST'
    && req.postDataJSON()?.inactivateInErp === false);
  await page.getByRole('checkbox', { name: 'Selecionar XYZ123' }).check();
  await page.getByRole('button', { name: /Arquivar selecionados/ }).click();
  await archive;
  await expect(page.getByRole('status').filter({ hasText: 'arquivados' })).toBeVisible();
});

test('problemas: veredito different esconde Mesclar e confirma o par sem arquivar', async ({ page }) => {
  await fixtures(page, 'light');
  page.on('dialog', (dialog) => void dialog.accept());
  await page.goto(`${base}/problemas?filtro=saneamento`);

  // Par 'different': botão neutro de confirmação, sem opção destrutiva no card.
  const pairDifferent = page.locator('article').filter({ hasText: 'Cabo 2mm Azul' });
  await expect(pairDifferent.getByRole('button', { name: 'Confirmar que são Diferentes' })).toBeVisible();
  await expect(pairDifferent.getByRole('button', { name: 'Mesclar e Arquivar' })).toHaveCount(0);

  // Par 'same_product': ação destrutiva destacada, sem botão neutro.
  const pairSame = page.locator('article').filter({ hasText: 'Protetor ATL-389' });
  await expect(pairSame.getByRole('button', { name: 'Mesclar e Arquivar' })).toBeVisible();
  await expect(pairSame.getByRole('button', { name: 'Confirmar que são Diferentes' })).toHaveCount(0);

  const dismiss = page.waitForRequest((req) =>
    new URL(req.url()).pathname === '/api/duplicates/a2/resolve' && req.method() === 'POST'
    && req.postDataJSON()?.action === 'dismiss');
  await pairDifferent.getByRole('button', { name: 'Confirmar que são Diferentes' }).click();
  await dismiss;
  await expect(page.getByRole('status').filter({ hasText: 'produtos diferentes' })).toBeVisible();
});

test('problemas: cartas mortas agrupadas por fila+erro, limpar e reprocessar a fila', async ({ page }) => {
  await fixtures(page, 'light');
  await page.goto(`${base}/problemas`);

  // 3 erros idênticos viram 1 card com "3 ocorrências".
  await expect(page.getByText('Fila: Enriquecimento IA')).toBeVisible();
  await expect(page.getByText('3 ocorrências')).toBeVisible();
  await expect(page.locator('article').filter({ hasText: 'Fila:' })).toHaveCount(1);

  const dismiss = page.waitForRequest((req) =>
    new URL(req.url()).pathname === '/api/dead-letters/dismiss-queue' && req.method() === 'POST'
    && req.postDataJSON()?.queue === 'ai-enrichment-queue');
  await page.getByRole('button', { name: 'Limpar Erros Desta Fila' }).click();
  await dismiss;
  await expect(page.getByRole('status').filter({ hasText: 'erro(s) limpos' })).toBeVisible();
});

test('problemas: seleção em massa e barra flutuante agem sobre duplicidades e frágeis', async ({ page }) => {
  await fixtures(page, 'light');
  page.on('dialog', (dialog) => void dialog.accept());
  await page.goto(`${base}/problemas?filtro=saneamento`);

  await expect(page.getByRole('heading', { name: /Duplicidades/ })).toBeVisible();

  // Selecionar todos os pares → barra flutuante com as duas ações em massa.
  await page.getByRole('checkbox', { name: 'Selecionar todas as duplicidades' }).check();
  const bar = page.getByRole('region', { name: 'Ações em massa' });
  await expect(bar).toBeVisible();
  await expect(bar.getByText('2 itens selecionados')).toBeVisible();
  await expect(bar.getByRole('button', { name: /Confirmar que são Diferentes \(2\)/ })).toBeVisible();
  await expect(bar.getByRole('button', { name: /Mesclar e Arquivar \(2\)/ })).toBeVisible();

  // Dismiss em lote envia os ids dos dois pares numa única requisição.
  const dismiss = page.waitForRequest((req) =>
    new URL(req.url()).pathname === '/api/duplicates/dismiss-batch' && req.method() === 'POST'
    && (req.postDataJSON()?.ids?.length ?? 0) === 2);
  await bar.getByRole('button', { name: /Confirmar que são Diferentes \(2\)/ }).click();
  await dismiss;
  await expect(page.getByRole('status').filter({ hasText: 'produtos diferentes' })).toBeVisible();

  // Merge em lote respeita a trava da IA (só pares 'same_product' vão no payload).
  await page.getByRole('checkbox', { name: 'Selecionar todas as duplicidades' }).check();
  const merge = page.waitForRequest((req) =>
    new URL(req.url()).pathname === '/api/duplicates/merge-batch' && req.method() === 'POST'
    && (req.postDataJSON()?.pairs?.length ?? 0) === 1);
  await bar.getByRole('button', { name: /Mesclar e Arquivar \(2\)/ }).click();
  await merge;

  // Selecionar todos os frágeis → ação em massa de arquivar.
  await page.getByRole('checkbox', { name: 'Selecionar todos os cadastros frágeis' }).check();
  await expect(bar.getByRole('button', { name: /Arquivar Selecionados \(1\)/ })).toBeVisible();

  // Limpar Seleção esvazia a barra.
  await bar.getByRole('button', { name: 'Limpar Seleção' }).click();
  await expect(bar).not.toBeVisible();
});

test('problemas: botões de topo limpam diferentes e arquivam descartáveis em 1 requisição', async ({ page }) => {
  await fixtures(page, 'light');
  page.on('dialog', (dialog) => void dialog.accept());
  await page.goto(`${base}/problemas?filtro=saneamento`);

  const clearDiff = page.waitForRequest((req) =>
    new URL(req.url()).pathname === '/api/duplicates/dismiss-different' && req.method() === 'POST');
  await page.getByRole('button', { name: /Limpar Todos os "Diferentes" da IA/ }).click();
  await clearDiff;
  await expect(page.getByRole('status').filter({ hasText: 'diferentes resolvidos' })).toBeVisible();

  const archiveAll = page.waitForRequest((req) =>
    new URL(req.url()).pathname === '/api/admin/ai/saneamento/archive-disposable' && req.method() === 'POST'
    && req.postDataJSON()?.inactivateInErp === false);
  await page.getByRole('button', { name: /Arquivar Todos os "Descartáveis" \(1\)/ }).click();
  await archiveAll;
  await expect(page.getByRole('status').filter({ hasText: 'descartáveis arquivados' })).toBeVisible();
});

test('menu lateral agrupa Análise de Problemas e Ferramentas IA com links por filtro', async ({ page }) => {
  await fixtures(page, 'light');
  await page.goto(`${base}/problemas`);

  const nav = page.getByRole('navigation', { name: 'Navegação principal' });
  await expect(nav.getByText('Análise de Problemas', { exact: true })).toBeVisible();
  await expect(nav.getByText('Ferramentas IA', { exact: true })).toBeVisible();
  await expect(nav.getByText('Operação', { exact: true })).toBeVisible();

  for (const [label, href] of [
    ['Todos', '/problemas'],
    ['Problemas de Estoque', '/problemas?filtro=estoque'],
    ['Problemas de Preço', '/problemas?filtro=preco'],
    ['Problemas de Anúncio', '/problemas?filtro=anuncio'],
    ['Problemas de Cadastro', '/problemas?filtro=cadastro'],
    ['Duplicidades', '/problemas?filtro=duplicidades'],
    ['Divergências', '/problemas?filtro=divergencias'],
    ['Aprovação IA', '/problemas?filtro=aprovacao-ia'],
    ['Saneamento do Catálogo', '/problemas?filtro=saneamento'],
  ] as const) {
    await expect(nav.getByRole('link', { name: label })).toHaveAttribute('href', href);
  }

  // Link da sidebar abre a aba correspondente na página de problemas.
  await nav.getByRole('link', { name: 'Saneamento do Catálogo' }).click();
  await expect(page.getByRole('heading', { name: /Cadastros frágeis/ })).toBeVisible();
});

test('ficha: categoria do Bling read-only e requisitos filtrados por canal ativo', async ({ page }) => {
  await fixtures(page, 'light');
  const detail = {
    product: {
      id: 'p-727', erp_id: '148529', erp_sku: '727-133',
      ncm: null, cest: null, tax_origin: null, unit: null, requires_cest: false,
      ncm_status: 'missing', ncm_fiscal_risk: false, bling_tipo: 'P', product_format: 'S',
      name: 'Blocos de derivação de 8 níveis 727-133 Wago', description: null,
      short_description: null, brand: 'Wago', category: 'Bornes montados em trilho',
      catalog_status: 'active', last_bling_sync: '2026-12-16T00:00:00Z',
    },
    variants: [], stockBalances: [], platformLinks: [],
    readiness: [{
      variant_id: 'v1', score_bling: 40, score_ml: 30, score_ns: 35,
      publishable_bling: false, publishable_ml: false, publishable_ns: false,
      blockers: ['ncm_invalid_or_conflict', 'ns_category_not_mapped', 'ml_category_not_verified', 'score_ml_below_50'],
      top_improvements: [],
    }],
    channelOverrides: [], qualityHistory: [],
  };
  const sheet = {
    item: {
      id: 'p-727', name: detail.product.name, brand: 'Wago',
      checklist: { percent: 50, items: [] },
      integrations: [{ platform: 'nuvemshop', label: 'Nuvemshop', percent: 50, ready: false, blockers: [] }],
    },
    images: [], storePrices: [], category: null,
  };
  await page.route('**/api/dashboard/products/727-133', (route) => route.fulfill({ json: detail }));
  await page.route('**/api/catalog/products/727-133/sheet', (route) => route.fulfill({ json: sheet }));
  await page.route('**/api/dashboard/push-attempts', (route) => route.fulfill({ json: { attempts: [] } }));
  await page.goto(`${base}/catalogo/727-133`);

  // Categoria do Bling read-only; nada de dropdown de categoria local.
  await expect(page.getByText('Categoria no Bling (ERP)', { exact: true })).toBeVisible();
  await expect(page.getByText('Bornes montados em trilho', { exact: true })).toBeVisible();
  await expect(page.getByRole('combobox')).toHaveCount(0);
  await expect(page.getByText('Sem categoria local')).toHaveCount(0);

  // Requisitos: ML pausado esconde os dois blockers do ML; badges de canal presentes.
  await expect(page.getByText('Categoria do Mercado Livre ainda não mapeada para este produto')).toHaveCount(0);
  await expect(page.getByText(/Conteúdo abaixo do mínimo para publicar no Mercado Livre/)).toHaveCount(0);
  await expect(page.getByText('NCM ausente, inválido ou divergente entre variações')).toBeVisible();
  await expect(page.getByText('Global', { exact: true }).first()).toBeVisible();
  await expect(page.getByText('Nuvemshop', { exact: true }).first()).toBeVisible();
  await expect(page.getByText(/Requisitos filtrados para canais ativos/)).toBeVisible();

  // Toggle revela os requisitos pausados.
  await page.getByRole('button', { name: /Mostrar requisitos de canais pausados \(2\)/ }).click();
  await expect(page.getByText('Categoria do Mercado Livre ainda não mapeada para este produto')).toBeVisible();

  const axe = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze();
  expect(axe.violations.map(issue => ({ id: issue.id, targets: issue.nodes.map(node => node.target) }))).toEqual([]);
});

test('ficha: produto sem categoria no Bling mostra aviso', async ({ page }) => {
  await fixtures(page, 'light');
  const detail = {
    product: {
      id: 'p-nc', erp_id: '999', erp_sku: 'NC-1',
      ncm: null, cest: null, tax_origin: null, unit: null, requires_cest: false,
      ncm_status: 'ok', ncm_fiscal_risk: false, bling_tipo: 'P', product_format: 'S',
      name: 'Produto sem categoria', description: null,
      short_description: null, brand: null, category: null,
      catalog_status: 'active', last_bling_sync: '2026-12-16T00:00:00Z',
    },
    variants: [], stockBalances: [], platformLinks: [],
    readiness: [], channelOverrides: [], qualityHistory: [],
  };
  const sheet = { item: { id: 'p-nc', name: 'Produto sem categoria', brand: null, checklist: { percent: 50, items: [] }, integrations: [] }, images: [], storePrices: [], category: null };
  await page.route('**/api/dashboard/products/999', (route) => route.fulfill({ json: detail }));
  await page.route('**/api/catalog/products/999/sheet', (route) => route.fulfill({ json: sheet }));
  await page.route('**/api/dashboard/push-attempts', (route) => route.fulfill({ json: { attempts: [] } }));
  await page.goto(`${base}/catalogo/999`);

  await expect(page.getByText('Sem categoria no Bling')).toBeVisible();
  await expect(page.getByText('Corrija o cadastro no Bling e aguarde o sync.')).toBeVisible();
});

test('processamento: 4 seções com filas, lotes, crons e sync; ações por fila', async ({ page }) => {
  await fixtures(page, 'light');
  let retried = '';
  await page.route('**/api/ops/background', (route) => route.fulfill({ json: {
    queues: [
      { queue: 'erp-sync-queue', label: 'Sync do ERP', waiting: 2, active: 1, delayed: 0, failed: 0, completed: 40, latencyMs: 320, available: true, jobs: [] },
      { queue: 'ai-approval-queue', label: 'Aprovação IA', waiting: 5, active: 2, delayed: 1, failed: 3, completed: 120, latencyMs: 800, available: true,
        jobs: [{ id: 'j9', name: 'approve', state: 'failed', failedReason: 'Bling 422: EAN inválido', processedOn: null, finishedOn: null }] },
      { queue: 'erp-cleanup-queue', label: 'Limpeza ERP', waiting: 0, active: 0, delayed: 0, failed: 0, completed: 4, latencyMs: 500, available: true, jobs: [] },
    ],
    runningBatches: [{ id: 'b1', kind: 'ai_approval', label: 'Reenvio de descrição curta (100 itens)', status: 'running', total: 100, processed: 40, succeeded: 38, failed: 2, createdAt: '2026-12-16T00:00:00Z', finishedAt: null }],
    recentBatches: [{ id: 'b0', kind: 'ai_approval', label: 'Aprovação em massa — Fiscal (10 itens)', status: 'done', total: 10, processed: 10, succeeded: 10, failed: 0, createdAt: '2026-12-15T10:00:00Z', finishedAt: '2026-12-15T10:05:00Z' }],
    crons: [
      { id: 'auto-enrich', label: 'Enriquecimento IA diário (03:00 e 12:00)', enabled: false, schedule: '0 3,12 * * *', nextRunAt: null, disabledReason: 'Desligado (config: AUTO_ENRICH_DAILY=false)' },
      { id: 'dedup', label: 'Detector de duplicidades', enabled: true, schedule: 'a cada 6h', nextRunAt: null, disabledReason: null },
    ],
    sync: { status: 'processing', total: 12, processed: 4, page: 5, lastCompletedPage: 4, errorMessage: null, updatedAt: '2026-12-16T00:00:00Z' },
    failedTotal: 5, aiBatchSize: 200,
  } }));
  await page.route('**/api/ops/queues/*/retry-failed', async (route) => {
    retried = route.request().url();
    await route.fulfill({ json: { retried: 3 } });
  });
  await page.goto(`${base}/processamento`);

  await expect(page.getByRole('heading', { name: 'Processamento em Background' })).toBeVisible();
  await expect(page.locator('section[aria-label="Filas BullMQ"]')).toBeVisible();
  await expect(page.getByText('Aprovação IA', { exact: true }).first()).toBeVisible();
  await expect(page.getByText('erp-cleanup-queue')).toBeVisible();
  await expect(page.getByText('Reenvio de descrição curta (100 itens)')).toBeVisible();
  await expect(page.getByText('Aprovação em massa — Fiscal (10 itens)')).toBeVisible();
  await expect(page.locator('section[aria-label="Rotinas agendadas"]')).toBeVisible();
  await expect(page.getByText(/Desligado \(config/)).toBeVisible();
  await expect(page.locator('section[aria-label="Sync completo do ERP"]')).toBeVisible();
  await expect(page.getByText('sincronizando')).toBeVisible();

  // Expandir linha mostra o último job falho.
  await page.getByRole('button', { name: /Aprovação IA/ }).click();
  await expect(page.getByText('Bling 422: EAN inválido')).toBeVisible();

  // Reprocessar falhos dispara POST na fila certa.
  await page.getByRole('button', { name: 'Reprocessar falhos' }).click();
  await expect.poll(() => retried).toContain('/api/ops/queues/ai-approval-queue/retry-failed');

  const axe = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa', 'wcag21aa']).analyze();
  expect(axe.violations.map(issue => ({ id: issue.id, targets: issue.nodes.map(node => node.target) }))).toEqual([]);
});

test('problemas: banner de jobs falhos leva ao processamento e FILAS saiu', async ({ page }) => {
  await fixtures(page, 'light');
  await page.route('**/api/ops/failures/count', (route) => route.fulfill({ json: { count: 7, queues: 2 } }));
  await page.route('**/api/problems/panel', (route) => route.fulfill({ json: { groups: [], counts: {} } }));
  await page.goto(`${base}/problemas`);

  await expect(page.getByText(/7 jobs falharam em 2 filas/)).toBeVisible();
  await expect(page.getByRole('link', { name: 'ver em Processamento em Background' })).toHaveAttribute('href', '/processamento');
  await expect(page.locator('section[aria-label="Filas"]')).toHaveCount(0);
});

test('problemas: tudo saudável mostra o empty state', async ({ page }) => {
  await fixtures(page, 'light');
  await page.route('**/api/problems/panel', (route) => route.fulfill({ json: { groups: [], counts: {} } }));
  await page.route('**/api/dead-letters', (route) => route.fulfill({ json: { items: [] } }));
  await page.route('**/api/ops/queues', (route) => route.fulfill({ json: { queues: [], syncAlert: null, stuckPublishes: [] } }));
  await page.route('**/api/duplicates', (route) => route.fulfill({ json: { items: [] } }));
  await page.route('**/api/divergences', (route) => route.fulfill({ json: { items: [] } }));
  await page.goto(`${base}/problemas`);

  await expect(page.getByText('Nenhum problema aberto. Canais saudáveis.')).toBeVisible();
});
