'use client';

import React, { useEffect, useState } from 'react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import {
  ArrowLeft,
  ShieldCheck,
  CheckCircle2,
  Lock,
  ExternalLink,
  Layers,
  FileText,
  Send,
  History,
  Database,
  Download,
  RefreshCw,
  Settings2,
  Zap,
} from 'lucide-react';
import { buildBlingProductUrl } from '../../../utils/matching-signals';
import { translateBlockerToPlainPortuguese } from '../../../utils/operational-state';
import { apiFetch, ApiError } from '../../../utils/api-client';
import { EmptySkuNotice, isBlankSku } from '../../../components/empty-sku-notice';
import { MERCADO_LIVRE_ACTIVE } from '../../../config/channels';
import { AllClearRow, BlockerRow, ChecklistBadge, ReadinessHeroCard } from '../../../components/product-readiness';
import { Toaster, ToastMessage } from '../../../components/toaster';

interface PushAttemptRow {
  id: string;
  productName: string;
  channel: string;
  operationType: string;
  state: string;
  createdAt: string;
  completedSteps: string[];
  failedStep: string | null;
  failureReason: string | null;
}

type ProductTab = 'geral' | 'variacoes' | 'imagens' | 'atributos' | 'canais' | 'fiscal';

const CHANNEL_NAME: Record<string, string> = {
  nuvemshop: 'Nuvemshop',
  mercadolivre: 'Mercado Livre',
};

// Canal do blocker do CRE: prefixos ml_/score_ml_ = Mercado Livre, ns_/score_ns_ = Nuvemshop, resto = Global.
type BlockerChannel = 'global' | 'nuvemshop' | 'mercadolivre';

function blockerChannel(code: string): BlockerChannel {
  if (code.startsWith('ml_') || code.startsWith('score_ml_')) return 'mercadolivre';
  if (code.startsWith('ns_') || code.startsWith('score_ns_')) return 'nuvemshop';
  return 'global';
}

const BLOCKER_CHANNEL_LABEL: Record<BlockerChannel, string> = {
  global: 'Global',
  nuvemshop: 'Nuvemshop',
  mercadolivre: 'Mercado Livre',
};

const BLOCKER_CHANNEL_NEXT_STEP: Record<BlockerChannel, string> = {
  global: 'Corrigir no ERP (Bling)',
  nuvemshop: 'Corrigir na Nuvemshop',
  mercadolivre: 'Corrigir no Mercado Livre',
};

const BLOCKER_CHANNEL_ORDER: Record<BlockerChannel, number> = {
  global: 0,
  nuvemshop: 1,
  mercadolivre: 2,
};

function channelName(platform: string): string {
  return CHANNEL_NAME[platform] ?? platform;
}

const TABS: Array<{ id: ProductTab; label: string }> = [
  { id: 'geral', label: 'Geral' },
  { id: 'variacoes', label: 'Variações' },
  { id: 'imagens', label: 'Imagens' },
  { id: 'atributos', label: 'Atributos' },
  { id: 'canais', label: 'Canais' },
  { id: 'fiscal', label: 'Fiscal' },
];

interface CatalogSheet {
  item: {
    id: string;
    name: string | null;
    brand: string | null;
    checklist: { percent: number; items: Array<{ code: string; ok: boolean; blocks?: boolean; title: string; fixHref: string }> };
    integrations?: Array<{
      platform: string;
      label: string;
      percent: number;
      ready: boolean;
      blockers: Array<{ code: string; title: string; fixHref: string; where: 'erp' | 'hub'; blocks: boolean }>;
    }>;
  };
  images: Array<{ url_normalized: string; is_cover_eligible: boolean; rights_status: string; position_ml: number | null; position_ns: number | null }>;
  storePrices: Array<{ platform: string; store_price: string | null; store_promotional_price: string | null }>;
  category: { id: string; name: string } | null;
}

interface HubCategoryOption {
  id: string;
  name: string;
}

interface ProductDetailPayload {
  product: {
    id: string;
    erp_id: string;
    erp_sku: string;
    ncm: string | null;
    cest: string | null;
    tax_origin: number | null;
    unit: string | null;
    requires_cest: boolean;
    ncm_status: string;
    ncm_fiscal_risk: boolean;
    bling_tipo: string;
    product_format: string;
    name: string | null;
    description: string | null;
    short_description: string | null;
    brand: string | null;
    category: string | null;
    catalog_status: string;
    last_bling_sync: string | null;
  };
  variants: Array<{
    id: string;
    erp_sku: string;
    is_default: boolean;
    product_format: string;
    price: string | null;
    cost_price: string | null;
    stock: string | null;
    net_weight: string | null;
    gross_weight: string | null;
    width: string | null;
    height: string | null;
    depth: string | null;
    ean: string | null;
    ean_status: string;
    fiscal_risk_flag: boolean;
    is_active: boolean;
  }>;
  stockBalances: Array<{
    variant_id: string;
    bling_warehouse_id: string;
    saldo_fisico: string;
    saldo_virtual: string;
  }>;
  platformLinks: Array<{
    platform: string;
    platform_product_id: string;
    match_confidence: number;
    sync_status: string;
  }>;
  readiness: Array<{
    variant_id: string;
    score_bling: number;
    score_ml: number;
    score_ns: number;
    publishable_bling: boolean;
    publishable_ml: boolean;
    publishable_ns: boolean;
    blockers: string[];
    top_improvements: Array<{
      channel: string;
      code: string;
      description: string;
      potentialGain: number;
    }>;
  }>;
  channelOverrides: Array<{
    platform: string;
    field: string;
    value: string;
    source: string;
    status: string;
  }>;
  qualityHistory: Array<{
    field_name: string;
    old_value: string | null;
    new_value: string | null;
    decision: string;
    source: string;
    mode: string;
    applied: boolean;
    created_at: string;
  }>;
}

function FichaUnicaProdutoPage({
  erpId,
}: {
  erpId: string;
}) {
  const searchParams = useSearchParams();
  const requested = searchParams.get('aba');
  const initialTab: ProductTab =
    requested === 'variacoes' || requested === 'imagens' || requested === 'atributos' || requested === 'canais' || requested === 'fiscal'
      ? requested
      : 'geral';
  const [activeTab, setActiveTab] = useState<ProductTab>(initialTab);
  const [detail, setDetail] = useState<ProductDetailPayload | null>(null);
  const [liveFromDb, setLiveFromDb] = useState<boolean>(false);
  const [loadState, setLoadState] = useState<'loading' | 'ok' | 'notfound' | 'error'>('loading');
  const [pushAttempts, setPushAttempts] = useState<PushAttemptRow[]>([]);
  const [sheet, setSheet] = useState<CatalogSheet | null>(null);
  const [channelSnapshots, setChannelSnapshots] = useState<Array<{
    marketplace: string;
    externalId: string;
    price: number | null;
    stock: number | null;
    title: string | null;
    images: string[];
    status: string | null;
  }>>([]);
  const [importNotice, setImportNotice] = useState<string | null>(null);
  const [places, setPlaces] = useState<Array<{ locationType: string; storeId: string; quantity: number; label: string; readOnly: boolean }>>([]);
  const [categories, setCategories] = useState<HubCategoryOption[]>([]);
  const [pendingAction, setPendingAction] = useState<'local' | 'erp' | null>(null);
  const [showPausedRequirements, setShowPausedRequirements] = useState(false);
  const [cooldown, setCooldown] = useState(0);
  const [menuOpen, setMenuOpen] = useState(false);
  const [toasts, setToasts] = useState<ToastMessage[]>([]);
  useEffect(() => {
    if (!menuOpen) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setMenuOpen(false);
    };
    const onPointer = (event: MouseEvent) => {
      if (!(event.target as HTMLElement | null)?.closest('[data-readiness-menu]')) setMenuOpen(false);
    };
    document.addEventListener('keydown', onKey);
    document.addEventListener('mousedown', onPointer);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('mousedown', onPointer);
    };
  }, [menuOpen]);

  useEffect(() => {
    if (cooldown <= 0) return;
    const timer = window.setInterval(() => {
      setCooldown((value) => (value <= 1 ? 0 : value - 1));
    }, 1000);
    return () => window.clearInterval(timer);
  }, [cooldown]);

  useEffect(() => {
    if (activeTab !== 'canais' || !sheet?.item.id) return;
    void apiFetch<{ snapshots: typeof channelSnapshots }>(`/api/catalog/products/${sheet.item.id}/channel-snapshots`)
      .then((payload) => setChannelSnapshots(payload.snapshots))
      .catch(() => setChannelSnapshots([]));
    void apiFetch<{ supported: boolean; places: typeof places }>(`/api/catalog/products/${sheet.item.id}/places`)
      .then((payload) => setPlaces(payload.supported ? payload.places : []))
      .catch(() => setPlaces([]));
  }, [activeTab, sheet?.item.id]);

  useEffect(() => {
    void (async () => {
      setLoadState('loading');
      try {
        const [json, push, sheetPayload, categoryPayload] = await Promise.all([
          apiFetch<ProductDetailPayload>(`/api/dashboard/products/${encodeURIComponent(erpId)}`),
          apiFetch<{ attempts: PushAttemptRow[] }>('/api/dashboard/push-attempts').catch(() => ({ attempts: [] })),
          apiFetch<CatalogSheet>(`/api/catalog/products/${encodeURIComponent(erpId)}/sheet`).catch(() => null),
          apiFetch<{ categories: HubCategoryOption[] }>('/api/catalog/categories').catch(() => ({ categories: [] })),
        ]);
        setDetail(json);
        setSheet(sheetPayload);
        setCategories(categoryPayload.categories);
        setPushAttempts(push.attempts.filter((a) => a.productName === json.product.name));
        setLiveFromDb(true);
        setLoadState('ok');
      } catch (err) {
        setLiveFromDb(false);
        setLoadState(err instanceof ApiError && err.status === 404 ? 'notfound' : 'error');
      }
    })();
  }, [erpId]);

  if (loadState !== 'ok' || !detail) {
    return (
      <main className="mx-auto max-w-6xl px-6 py-8">
        <Link href="/catalogo" className="inline-flex items-center gap-1.5 text-xs font-medium text-text-muted hover:text-text-primary">
          <ArrowLeft className="h-3.5 w-3.5" />
          Voltar para o Catálogo de Produtos
        </Link>
        <div
          role={loadState === 'loading' ? 'status' : 'alert'}
          className={`mt-6 rounded-xl border p-6 text-sm ${
            loadState === 'loading'
              ? 'border-border-color bg-bg-surface/60 text-text-muted'
              : 'border-rose-500/40 bg-rose-500/10 text-rose-200'
          }`}
        >
          {loadState === 'loading' && 'Carregando ficha do produto...'}
          {loadState === 'notfound' && `Produto Bling #${erpId} não encontrado no catálogo do HUB. Execute uma sincronização ou confira o ID.`}
          {loadState === 'error' && 'Não foi possível carregar a ficha do produto. Verifique se a API local está em execução.'}
        </div>
      </main>
    );
  }

  const prod = detail.product;
  const mainVar = detail.variants[0];
  const mainReadiness = detail.readiness[0];
  const activeIntegrations = (sheet?.item.integrations ?? []).filter(
    (channel) => MERCADO_LIVRE_ACTIVE || channel.platform !== 'mercadolivre'
  );
  const nsIntegration = activeIntegrations.find((channel) => channel.platform === 'nuvemshop');
  const mlIntegration = activeIntegrations.find((channel) => channel.platform === 'mercadolivre');

  /**
   * `local` relê só o banco do HUB. `erp` busca o produto no Bling (1 requisição,
   * mais uma por variação filha) e depois recalcula. Nos dois casos o botão fica
   * 5 s bloqueado para o operador não repetir a leitura.
   */
  async function runRecalculate(mode: 'local' | 'erp'): Promise<void> {
    if (pendingAction || cooldown > 0) return;
    const previous = nsIntegration?.percent ?? sheet?.item.checklist.percent ?? null;
    const loadingToastId = `${Date.now()}-erp`;
    setPendingAction(mode);
    if (mode === 'erp') {
      setToasts((prev) => [
        ...prev,
        { id: loadingToastId, variant: 'neutral', title: 'Buscando dados no Bling...' },
      ]);
    }
    try {
      const payload = await apiFetch<{
        item: CatalogSheet['item'];
        readiness: ProductDetailPayload['readiness'];
        notes?: string[];
      }>(
        `/api/catalog/products/${prod.id}/${mode === 'erp' ? 'sync-and-recalculate' : 'recalculate-readiness'}`,
        { method: 'POST' }
      );
      const next = payload.item.integrations?.find((channel) => channel.platform === 'nuvemshop')?.percent ?? null;
      setSheet((current) => (current ? { ...current, item: payload.item } : current));
      setDetail((current) => (current ? { ...current, readiness: payload.readiness } : current));
      setToasts((prev) => prev.filter((toast) => toast.id !== loadingToastId));

      const note = payload.notes?.[0];
      const id = `${Date.now()}-${mode}`;
      if (mode === 'erp') {
        setToasts((prev) => [
          ...prev,
          {
            id,
            variant: 'success',
            title: 'Prontidão atualizada com dados do ERP!',
            description: note ?? (next !== null ? `Nova nota: ${next}%` : undefined),
          },
        ]);
      } else if (previous !== null && next !== null && next > previous) {
        setToasts((prev) => [
          ...prev,
          { id, variant: 'success', title: `Prontidão atualizada! Nova nota: ${next}%` },
        ]);
      } else {
        setToasts((prev) => [
          ...prev,
          { id, variant: 'neutral', title: 'Prontidão verificada. Nenhuma alteração detectada.' },
        ]);
      }
    } catch (error) {
      setToasts((prev) => prev.filter((toast) => toast.id !== loadingToastId));
      setToasts((prev) => [
        ...prev,
        {
          id: `${Date.now()}-erro`,
          variant: 'warning',
          title: 'Não foi possível recalcular a prontidão.',
          description: error instanceof ApiError ? error.message : undefined,
        },
      ]);
    } finally {
      setPendingAction(null);
      setCooldown(5);
    }
  }

  return (
    <main className="mx-auto max-w-6xl px-6 py-8">
      <div className="mb-4">
        <Link
          href="/catalogo"
          className="inline-flex items-center gap-1.5 text-xs font-medium text-text-muted hover:text-text-primary"
        >
          <ArrowLeft className="h-3.5 w-3.5" />
          Voltar para o Catálogo de Produtos
        </Link>
      </div>

      {/* Cabeçalho da Ficha Única */}
      <header className="flex flex-col justify-between gap-4 rounded-2xl border border-border-color bg-bg-surface p-6 lg:flex-row lg:items-center">
        <div>
          <div className="flex flex-wrap items-center gap-2">
            <span className="rounded-md border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-0.5 font-mono text-xs font-semibold text-emerald-300">
              Bling ID #{prod?.erp_id ?? erpId}
            </span>
            {isBlankSku(prod?.erp_sku) ? (
              <EmptySkuNotice />
            ) : (
              <span className="rounded-md border border-border-color bg-bg-surface px-2.5 py-0.5 font-mono text-xs text-text-primary">
                SKU: {prod?.erp_sku}
              </span>
            )}
            <span className="inline-flex items-center gap-1 rounded-full border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-0.5 text-xs font-medium text-emerald-300">
              <ShieldCheck className="h-3.5 w-3.5" />
              {liveFromDb
                ? 'Dados reais lidos do PostgreSQL 16'
                : 'Fonte Soberana: Bling ERP v3'}
            </span>
          </div>
          <h1 className="mt-2 text-xl font-bold text-text-primary">
            {prod.name ?? `Produto Bling #${prod.erp_id}`}
          </h1>
          <p className="mt-1 text-xs text-text-muted">
            Ficha Única comparando Bling, Mercado Livre e Nuvemshop. Explica por que cada valor foi escolhido antes de qualquer escrita.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <a
            href={buildBlingProductUrl(prod?.erp_id ?? erpId)}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1.5 rounded-lg border border-border-color bg-bg-surface px-3.5 py-2 text-xs font-medium text-text-primary hover:bg-bg-base"
          >
            <span>Abrir no Bling</span>
            <ExternalLink className="h-3.5 w-3.5" />
          </a>
          <div className="relative flex items-stretch" data-readiness-menu>
            <button
              type="button"
              onClick={() => void runRecalculate('local')}
              disabled={pendingAction !== null || cooldown > 0}
              aria-busy={pendingAction !== null}
              className="inline-flex items-center gap-1.5 rounded-l-lg border border-border-color bg-bg-surface px-3.5 py-2 text-xs font-semibold text-text-primary transition hover:border-accent-copper/60 hover:text-accent-copper disabled:cursor-not-allowed disabled:opacity-60"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${pendingAction !== null ? 'animate-spin' : ''}`} aria-hidden />
              {pendingAction === 'erp'
                ? 'Buscando no ERP...'
                : pendingAction === 'local'
                  ? 'Recalculando...'
                  : cooldown > 0
                    ? `Aguarde ${cooldown}s`
                    : 'Atualizar Prontidão'}
            </button>
            <button
              type="button"
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              aria-label="Opções de recálculo da prontidão"
              onClick={() => setMenuOpen((open) => !open)}
              disabled={pendingAction !== null || cooldown > 0}
              className="inline-flex items-center rounded-r-lg border border-l-0 border-border-color bg-bg-surface px-2 text-text-muted transition hover:text-text-primary disabled:cursor-not-allowed disabled:opacity-60"
            >
              <Settings2 className="h-3.5 w-3.5" aria-hidden />
            </button>
            {menuOpen && (
              <div
                role="menu"
                className="absolute right-0 top-full z-20 mt-1.5 w-72 rounded-xl border border-border-color bg-bg-surface p-1.5 shadow-xl"
              >
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setMenuOpen(false);
                    void runRecalculate('local');
                  }}
                  className="flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2 text-left transition hover:bg-bg-base"
                >
                  <Zap className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" aria-hidden />
                  <span>
                    <span className="block text-xs font-semibold text-text-primary">Apenas recalcular</span>
                    <span className="block text-[11px] text-text-muted">Rápido: lê o banco do HUB, sem chamar o Bling.</span>
                  </span>
                </button>
                <button
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setMenuOpen(false);
                    void runRecalculate('erp');
                  }}
                  className="flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2 text-left transition hover:bg-bg-base"
                >
                  <Download className="mt-0.5 h-3.5 w-3.5 shrink-0 text-accent-copper" aria-hidden />
                  <span>
                    <span className="block text-xs font-semibold text-text-primary">Puxar do ERP e recalcular</span>
                    <span className="block text-[11px] text-text-muted">Busca este produto no Bling (1 requisição) e atualiza.</span>
                  </span>
                </button>
              </div>
            )}
          </div>
          {isBlankSku(prod?.erp_sku) ? (
            <span
              className="inline-flex cursor-not-allowed items-center gap-1.5 rounded-lg border border-rose-500/40 bg-rose-500/10 px-4 py-2 text-xs font-semibold text-rose-200"
              title="Produto sem SKU não entra na lista de envio"
            >
              <Send className="h-3.5 w-3.5" />
              Não entra na lista de envio
            </span>
          ) : (
            <Link
              href="/publicacoes"
              className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-4 py-2 text-xs font-semibold text-text-primary hover:bg-emerald-500"
            >
              <Send className="h-3.5 w-3.5" />
              <span>Simular sincronização</span>
            </Link>
          )}
        </div>
      </header>

      {/* Navegação das 7 Abas */}
      <nav aria-label="Seções da ficha" className="mt-6 flex flex-wrap gap-1 border-b border-border-color">
        {TABS.map((tab) => (
          <button
            key={tab.id}
            type="button"
            aria-current={activeTab === tab.id ? 'page' : undefined}
            onClick={() => setActiveTab(tab.id)}
            className={`-mb-px rounded-t-lg border-b-2 px-3.5 pb-2.5 pt-2 text-xs font-semibold transition ${
              activeTab === tab.id
                ? 'border-accent-copper text-text-primary'
                : 'border-transparent text-text-muted hover:border-border-color hover:text-text-primary'
            }`}
          >
            {tab.label}
          </button>
        ))}
      </nav>

      {/* Conteúdo da Aba Selecionada */}
      <section key={activeTab} className="ui-panel-reveal mt-6">
        {activeTab === 'geral' && (
          <div className="space-y-6">
            <div className={`grid gap-4 ${MERCADO_LIVRE_ACTIVE ? 'lg:grid-cols-3' : 'lg:grid-cols-2'}`}>
              <ReadinessHeroCard
                title="Bling ERP v3 · soberano"
                subtitle={mainReadiness?.publishable_bling ? 'Cadastro completo' : 'Cadastro com pendência'}
                score={mainReadiness?.score_bling}
                pendingCount={mainReadiness?.blockers.length}
                meta={
                  <>
                    Estoque seller publicado:{' '}
                    <strong className="tabular-nums text-text-primary">
                      {mainVar?.stock !== null && mainVar?.stock !== undefined
                        ? Math.floor(Number(mainVar.stock))
                        : 'aguardando leitura'}{' '}
                      un.
                    </strong>{' '}
                    · Depósito Geral 14886768228
                  </>
                }
              />

              {MERCADO_LIVRE_ACTIVE && (
                <ReadinessHeroCard
                  title="Mercado Livre · JHS SHOPPING"
                  subtitle={mainReadiness?.publishable_ml ? 'Apto para publicar' : 'Conteúdo em preparação'}
                  score={mainReadiness?.score_ml}
                  pendingCount={mlIntegration?.blockers.length}
                  meta={
                    mainReadiness?.publishable_ml
                      ? 'Categoria verificada e descrição técnica no mínimo.'
                      : 'Pendente de categoria verificada ou expansão da descrição técnica.'
                  }
                />
              )}

              <ReadinessHeroCard
                title="Nuvemshop · loja 6667412"
                subtitle={nsIntegration?.label ?? 'Sem leitura do canal'}
                score={mainReadiness?.score_ns}
                pendingCount={nsIntegration?.blockers.length}
                meta={
                  nsIntegration
                    ? `${nsIntegration.percent}% do checklist do HUB neste canal.`
                    : 'A prontidão do canal aparece depois da leitura do catálogo.'
                }
              />
            </div>

            <section className="rounded-2xl border border-border-color bg-bg-surface p-5">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <h2 className="text-sm font-bold text-text-primary">Prontidão para Canais</h2>
                <span className="text-[11px] text-text-muted">Só entram os canais ativos</span>
              </div>
              <p className="mt-1 text-xs text-text-muted">
                Cada pendência aparece uma vez, com o ícone do estado e a ação ao lado. Bloqueio impede o envio; aviso pede revisão.
              </p>

              <div className="mt-5 space-y-6">
                {activeIntegrations.map((channel) => (
                  <div key={channel.platform} className="space-y-3">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <span className="text-sm font-semibold text-text-primary">{channelName(channel.platform)}</span>
                        <span
                          className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] font-medium ${
                            channel.label === 'Conectado'
                              ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                              : channel.label === 'Vinculado com Pendência'
                                ? 'border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-200'
                                : channel.label === 'Bloqueado'
                                  ? 'border-rose-500/40 bg-rose-500/10 text-rose-700 dark:text-rose-300'
                                  : 'border-border-color bg-bg-base text-text-muted'
                          }`}
                        >
                          {channel.label}
                        </span>
                      </div>
                      <span className="text-xs tabular-nums text-text-muted">{channel.percent}% do checklist</span>
                    </div>
                    <div className="h-1.5 overflow-hidden rounded-full bg-bg-base">
                      <div
                        className={`ui-progress h-full w-full rounded-full ${
                          channel.percent >= 100 ? 'bg-emerald-500' : channel.percent >= 50 ? 'bg-amber-500' : 'bg-rose-500'
                        }`}
                        style={{ transform: `scaleX(${Math.max(0, Math.min(1, channel.percent / 100))})` }}
                      />
                    </div>
                    <ul className="space-y-2">
                      {channel.blockers.length > 0 ? (
                        channel.blockers.map((blocker) => (
                          <BlockerRow
                            key={`${channel.platform}-${blocker.code}`}
                            title={blocker.title}
                            blocks={blocker.blocks}
                            where={blocker.where}
                            fixHref={blocker.fixHref}
                            erpUrl={buildBlingProductUrl(prod.erp_id)}
                          />
                        ))
                      ) : (
                        <AllClearRow text="Nenhuma pendência neste canal. O checklist está completo." />
                      )}
                    </ul>
                  </div>
                ))}
                {activeIntegrations.length === 0 && (
                  <p className="text-xs text-text-muted">A prontidão aparece depois da leitura do catálogo.</p>
                )}
              </div>
            </section>

            <section className="rounded-2xl border border-border-color bg-bg-surface p-5">
              <h2 className="text-sm font-bold text-text-primary">Anúncio lido do canal</h2>
              <p className="mt-1 text-xs text-text-muted">Retrato da última reconciliação. Preço e estoque do ERP não mudam.</p>
              {importNotice && <p className="mt-2 text-xs text-text-muted" role="status">{importNotice}</p>}
              {channelSnapshots.length === 0 && <p className="mt-3 text-xs text-text-muted">Nenhum anúncio reconciliado para este produto.</p>}
              <div className="mt-3 space-y-3">
                {channelSnapshots.map((snapshot) => (
                  <article key={snapshot.marketplace} className="rounded-xl border border-border-color bg-bg-base/60 p-3.5">
                    <p className="text-[11px] font-semibold uppercase tracking-wider text-text-muted">
                      {channelName(snapshot.marketplace)} · {snapshot.externalId}
                    </p>
                    <p className="mt-1 text-sm text-text-primary">{snapshot.title ?? 'Sem título'}</p>
                    <p className="mt-1 text-xs tabular-nums text-text-muted">
                      Preço no canal: {snapshot.price ?? '—'} · Estoque no canal: {snapshot.stock ?? '—'} · {snapshot.status ?? 'Sem status'}
                    </p>
                    {(sheet?.images.length ?? 0) === 0 && snapshot.images[0] && (
                      <button
                        type="button"
                        onClick={() => {
                          void apiFetch(`/api/catalog/products/${sheet?.item.id}/images/import-channel`, {
                            method: 'POST',
                            json: { marketplace: snapshot.marketplace, url: snapshot.images[0] },
                          }).then(() => setImportNotice('Imagem importada para o HUB. O ERP não foi alterado.'))
                            .catch(() => setImportNotice('Não foi possível importar a imagem.'));
                        }}
                        className="mt-2 rounded-lg bg-emerald-700 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-600"
                      >
                        Importar Imagem do Canal
                      </button>
                    )}
                  </article>
                ))}
              </div>
            </section>

            {places.length > 0 && (
              <section className="rounded-2xl border border-border-color bg-bg-surface p-5">
                <h2 className="text-sm font-bold text-text-primary">Depósitos do anúncio</h2>
                <p className="mt-1 text-xs text-text-muted">O Mercado Livre aceita mais de um centro. Full continua somente leitura.</p>
                <ul className="mt-3 space-y-2">
                  {places.map((place) => (
                    <li key={`${place.locationType}-${place.storeId}`} className="flex items-center justify-between gap-3 rounded-xl border border-border-color bg-bg-base/60 px-3 py-2 text-sm">
                      <span className="text-text-primary">{place.label}{place.storeId ? ` · ${place.storeId}` : ''}</span>
                      <span className="tabular-nums text-text-muted">{place.quantity} un.{place.readOnly ? ' · sem edição' : ''}</span>
                    </li>
                  ))}
                </ul>
              </section>
            )}

            {(() => {
              const allBlockers = mainReadiness?.blockers ?? [];
              const visibleBlockers = allBlockers
                .filter((b) => showPausedRequirements || MERCADO_LIVRE_ACTIVE || blockerChannel(b) !== 'mercadolivre')
                .sort((a, b) => BLOCKER_CHANNEL_ORDER[blockerChannel(a)] - BLOCKER_CHANNEL_ORDER[blockerChannel(b)]);
              const pausedCount = allBlockers.filter((b) => !MERCADO_LIVRE_ACTIVE && blockerChannel(b) === 'mercadolivre').length;
              if (visibleBlockers.length === 0 && pausedCount === 0) return null;
              return (
                <section className="rounded-2xl border border-border-color bg-bg-surface p-5">
                  <h2 className="text-sm font-bold text-text-primary">Requisitos Pendentes Explicados para o Operador</h2>
                  <div className="mt-3 grid gap-3 sm:grid-cols-2">
                    {visibleBlockers.map((b) => {
                      const tr = translateBlockerToPlainPortuguese(b);
                      const channel = blockerChannel(b);
                      const nextStep = tr.engineCode === b ? BLOCKER_CHANNEL_NEXT_STEP[channel] : tr.nextStep;
                      return (
                        <div key={b} className="rounded-xl border border-border-color bg-bg-base/60 p-3.5 text-xs">
                          <div className="flex items-start justify-between gap-2">
                            <p className="font-semibold text-amber-700 dark:text-amber-300">{tr.title}</p>
                            <span className="shrink-0 rounded-md border border-border-color bg-bg-surface px-1.5 py-0.5 text-[10px] font-semibold text-text-muted">
                              {BLOCKER_CHANNEL_LABEL[channel]}
                            </span>
                          </div>
                          <p className="mt-1 text-text-muted">
                            <strong>Próximo passo:</strong> {nextStep}
                          </p>
                        </div>
                      );
                    })}
                  </div>
                  {!MERCADO_LIVRE_ACTIVE && (
                    <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
                      <p className="text-[11px] text-text-muted">
                        Requisitos filtrados para canais ativos (Nuvemshop, Bling). Mercado Livre está pausado e não está sendo avaliado.
                      </p>
                      {pausedCount > 0 && (
                      <button
                        type="button"
                        onClick={() => setShowPausedRequirements((v) => !v)}
                        className="rounded-lg border border-border-color px-2.5 py-1 text-[11px] font-semibold text-text-primary hover:bg-bg-base"
                      >
                        {showPausedRequirements ? 'Ocultar canais pausados' : `Mostrar requisitos de canais pausados (${pausedCount})`}
                      </button>
                      )}
                    </div>
                  )}
                </section>
              );
            })()}

            <section className="rounded-2xl border border-border-color bg-bg-surface p-5">
              <div className="flex items-center gap-2 text-sm font-bold text-text-primary">
                <Database className="h-4 w-4 text-emerald-500 dark:text-emerald-400" />
                <h2>Campos Protegidos (Grupo A — Soberania Absoluta do Bling)</h2>
              </div>
              <p className="mt-1 text-xs text-text-muted">
                Estes valores jamais são sobrescritos por dados vindos do Mercado Livre ou da Nuvemshop.
              </p>

              <div className="mt-4 grid gap-3 sm:grid-cols-2">
                <div className="rounded-xl border border-border-color bg-bg-base/60 p-3.5">
                  <span className="text-[11px] uppercase tracking-wider text-text-muted">Nome do ERP</span>
                  <p className="mt-1 text-sm font-semibold text-text-primary">{prod.name ?? 'Sem nome'}</p>
                </div>
                <div className="rounded-xl border border-border-color bg-bg-base/60 p-3.5">
                  <span className="text-[11px] uppercase tracking-wider text-text-muted">Marca</span>
                  <p className="mt-1 text-sm font-semibold text-text-primary">{prod.brand || sheet?.item.brand || 'Sem marca'}</p>
                </div>
              </div>

              <label className="mt-4 block max-w-sm text-[11px] uppercase tracking-wider text-text-muted">
                Categoria do catálogo
                <select
                  value={sheet?.category?.id ?? ''}
                  onChange={(event) => {
                    const hubCategoryId = event.target.value || null;
                    void apiFetch(`/api/catalog/products/${prod.id}/category`, {
                      method: 'PUT',
                      json: { hubCategoryId },
                    }).then(() => {
                      const selected = categories.find((category) => category.id === hubCategoryId) ?? null;
                      setSheet((current) => current ? { ...current, category: selected } : current);
                    });
                  }}
                  className="mt-1 block w-full rounded-lg border border-border-color bg-bg-base px-2.5 py-2 text-xs normal-case tracking-normal text-text-primary"
                >
                  <option value="">Sem categoria local</option>
                  {categories.map((category) => (
                    <option key={category.id} value={category.id}>{category.name}</option>
                  ))}
                </select>
              </label>

              {sheet && (
                <div className="mt-5">
                  <p className="text-[11px] uppercase tracking-wider text-text-muted">Checklist do catálogo</p>
                  <div className="mt-2 flex flex-wrap gap-2">
                    {sheet.item.checklist.items.map((item) => (
                      <ChecklistBadge
                        key={item.code}
                        title={item.title}
                        ok={item.ok}
                        blocks={item.blocks ?? true}
                        fixHref={item.ok ? undefined : item.fixHref}
                      />
                    ))}
                  </div>
                </div>
              )}

              <div className="mt-5 grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
                <div className="flex h-full flex-col justify-between rounded-xl border border-border-color bg-bg-base/60 p-4">
                  <span className="text-[11px] uppercase tracking-wider text-text-muted">Preço de Cadastro</span>
                  <p className="mt-1 font-mono text-base font-bold tabular-nums text-text-primary">
                    {mainVar?.price ? `R$ ${mainVar.price}` : 'Sem preço'}
                  </p>
                  <span className="mt-1 text-[11px] text-emerald-600 dark:text-emerald-400">Origem: Bling v3</span>
                </div>
                <div className="flex h-full flex-col justify-between rounded-xl border border-border-color bg-bg-base/60 p-4">
                  <span className="text-[11px] uppercase tracking-wider text-text-muted">Preço de Custo</span>
                  <p className="mt-1 font-mono text-base font-bold tabular-nums text-text-primary">
                    {mainVar?.cost_price ? `R$ ${mainVar.cost_price}` : 'Custo ausente'}
                  </p>
                  <span className="mt-1 text-[11px] text-text-muted">Nunca presumido como zero</span>
                </div>
                <div className="flex h-full flex-col justify-between rounded-xl border border-border-color bg-bg-base/60 p-4">
                  <span className="text-[11px] uppercase tracking-wider text-text-muted">Estoque Publicável (Seller)</span>
                  <p className="mt-1 font-mono text-base font-bold tabular-nums text-text-primary">
                    {mainVar?.stock !== null && mainVar?.stock !== undefined
                      ? `${Math.floor(Number(mainVar.stock))} un.`
                      : 'Aguardando leitura'}
                  </p>
                  <span className="mt-1 text-[11px] text-text-muted">Soma apenas depósitos seller</span>
                </div>
                <div className="flex h-full flex-col justify-between rounded-xl border border-border-color bg-bg-base/60 p-4">
                  <span className="text-[11px] uppercase tracking-wider text-text-muted">Marca / Formato</span>
                  <p className="mt-1 text-sm font-bold text-text-primary">
                    {prod?.brand || 'Sem marca'} · Formato {prod?.product_format ?? 'S'}
                  </p>
                  <span className="mt-1 text-[11px] text-text-muted">Unidade: {prod?.unit ?? 'UN'}</span>
                </div>
              </div>
            </section>
          </div>
        )}

        {activeTab === 'imagens' && (
          <div className="rounded-2xl border border-border-color bg-bg-surface p-5">
            <div className="flex items-center gap-2 text-sm font-bold text-text-primary">
              <FileText className="h-4 w-4 text-sky-400" />
              <h2>Comparação de Conteúdo por Fonte (Bling vs Marketplaces)</h2>
            </div>
            <p className="mt-1 text-xs text-text-muted">
              Nome e descrição do Bling permanecem intocáveis; títulos e descrições específicos por canal ficam em <code className="text-text-muted">channel_content_overrides</code>.
            </p>

            <div className="mt-4 overflow-x-auto">
              {(sheet?.images.length ?? 0) === 0 && (
                <p className="mb-3 text-xs text-text-muted">Nenhuma imagem elegível no banco.</p>
              )}
              <ul className="mb-4 space-y-1 text-xs text-text-muted">
                {sheet?.images.map((image) => (
                  <li key={image.url_normalized}>
                    {image.is_cover_eligible ? 'Capa' : 'Imagem'} · ML {image.position_ml ?? '—'} · NS {image.position_ns ?? '—'} · {image.rights_status}
                  </li>
                ))}
              </ul>
              <form
                className="mb-4 flex flex-wrap items-end gap-2"
                onSubmit={(event) => {
                  event.preventDefault();
                  const form = event.currentTarget;
                  const url = String(new FormData(form).get('url') ?? '').trim();
                  if (!sheet || url.length < 8) return;
                  void apiFetch<{ checklist: CatalogSheet['item']['checklist'] }>(
                    `/api/catalog/products/${sheet.item.id}/cover`,
                    { method: 'POST', json: { url } }
                  ).then((result) => {
                    setSheet((current) => current ? {
                      ...current,
                      images: [
                        { url_normalized: url, is_cover_eligible: true, rights_status: 'owned', position_ml: null, position_ns: null },
                        ...current.images.filter((image) => image.url_normalized !== url),
                      ],
                      item: { ...current.item, checklist: result.checklist },
                    } : current);
                    form.reset();
                  });
                }}
              >
                <label className="text-[11px] text-text-muted">
                  URL da capa
                  <input name="url" className="mt-1 block w-72 rounded border border-border-color bg-bg-base px-2 py-1 text-xs text-text-primary" />
                </label>
                <button type="submit" className="rounded bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-text-primary">
                  Salvar capa
                </button>
              </form>
              <table className="w-full text-left text-xs">
                <thead className="border-b border-border-color text-[11px] uppercase text-text-muted">
                  <tr>
                    <th className="py-2.5 pr-4">Campo</th>
                    <th className="py-2.5 px-4">Valor no Bling ERP</th>
                    <th className="py-2.5 pl-4">Regra Aplicada pelo HUB</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border-color">
                  <tr>
                    <td className="py-3 pr-4 font-semibold text-text-primary">Título Mestre</td>
                    <td className="py-3 px-4 text-text-primary">{prod?.name}</td>
                    <td className="py-3 pl-4 text-emerald-400 font-medium">
                      KEEP — Protegido (nunca recebe texto de marketplace)
                    </td>
                  </tr>
                  <tr>
                    <td className="py-3 pr-4 font-semibold text-text-primary">Peso Líquido / Bruto</td>
                    <td className="py-3 px-4 font-mono text-text-primary">
                      {mainVar?.net_weight ?? '—'} kg / {mainVar?.gross_weight ?? '—'} kg
                    </td>
                    <td className="py-3 pl-4 text-text-muted">
                      Peso — só enriquece se o Bling estiver vazio ou com valor sentinela
                    </td>
                  </tr>
                  <tr>
                    <td className="py-3 pr-4 font-semibold text-text-primary">Dimensões (L × A × P)</td>
                    <td className="py-3 px-4 font-mono text-text-primary">
                      {mainVar?.width ?? '—'} × {mainVar?.height ?? '—'} × {mainVar?.depth ?? '—'} cm
                    </td>
                    <td className="py-3 pl-4 text-text-muted">
                      Enviadas no passo isolado <code>measures</code> na Nuvemshop (sem preço/estoque)
                    </td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>
        )}

        {activeTab === 'variacoes' && (
          <div className="rounded-2xl border border-border-color bg-bg-surface p-5">
            <div className="flex items-center gap-2 text-sm font-bold text-text-primary">
              <Layers className="h-4 w-4 text-emerald-400" />
              <h2>Variações e Saldos por Depósito (`variant_stock_balances`)</h2>
            </div>
            <div className="mt-4 grid gap-3 sm:grid-cols-2 text-xs">
              {(detail?.stockBalances ?? []).map((bal) => (
                <div
                  key={`${bal.variant_id}-${bal.bling_warehouse_id}`}
                  className="rounded-lg border border-border-color bg-bg-base p-3.5"
                >
                  <span className="font-mono font-bold text-emerald-400">
                    Depósito #{bal.bling_warehouse_id}
                  </span>
                  <p className="mt-1 text-text-primary">
                    Saldo Físico: <strong>{Math.floor(Number(bal.saldo_fisico))}</strong> · Saldo Virtual:{' '}
                    <strong>{Math.floor(Number(bal.saldo_virtual))}</strong>
                  </p>
                </div>
              ))}
            </div>
          </div>
        )}

        {activeTab === 'atributos' && (
          <div className="rounded-2xl border border-border-color bg-bg-surface p-5 text-sm text-text-primary">
            <h2 className="font-bold text-text-primary">Atributos usados no mapeamento</h2>
            <p className="mt-2 text-xs text-text-muted">
              Marca: {prod.brand || 'sem marca'}. Os mapas por categoria ficam em Atributos.
            </p>
            <Link href="/atributos" className="mt-3 inline-block text-xs font-semibold text-emerald-300 underline">
              Abrir mapas da categoria
            </Link>
          </div>
        )}

        {activeTab === 'fiscal' && (
          <div className="rounded-2xl border border-border-color bg-bg-surface p-5 space-y-4">
            <div className="flex items-center gap-2 text-sm font-bold text-text-primary">
              <Lock className="h-4 w-4 text-amber-400" />
              <h2>Conformidade Fiscal (EAN, NCM, CEST e Origem)</h2>
            </div>
            <div className="grid gap-3 sm:grid-cols-4 text-xs">
              <div className="rounded-lg border border-border-color bg-bg-base p-3.5">
                <span className="text-text-muted">EAN / GTIN</span>
                <p className="mt-1 font-mono font-bold text-emerald-400">
                  {mainVar?.ean || 'Ausente'}
                </p>
                <span className="text-[11px] text-text-muted">
                  Situação: {mainVar?.ean_status ?? 'sem variante'}
                </span>
              </div>
              <div className="rounded-lg border border-border-color bg-bg-base p-3.5">
                <span className="text-text-muted">NCM (master_products)</span>
                <p className="mt-1 font-mono font-bold text-text-primary">
                  {prod?.ncm || 'Ausente'}
                </p>
                <span className="text-[11px] text-emerald-400">
                  Situação: {prod.ncm_status}
                </span>
              </div>
              <div className="rounded-lg border border-border-color bg-bg-base p-3.5">
                <span className="text-text-muted">CEST (Espelho Bling)</span>
                <p className="mt-1 font-mono font-bold text-text-primary">
                  {prod?.cest || 'Não informado'}
                </p>
                <span className="text-[11px] text-text-muted">Informativo (não bloqueia push)</span>
              </div>
              <div className="rounded-lg border border-border-color bg-bg-base p-3.5">
                <span className="text-text-muted">Origem Fiscal</span>
                <p className="mt-1 font-bold text-text-primary">
                  {prod.tax_origin === null ? 'Não informada' : prod.tax_origin === 0 ? '0 — Nacional' : `${prod.tax_origin} — ver tabela de origem`}
                </p>
                <span className="text-[11px] text-text-muted">Emitido na NF-e pelo Bling</span>
              </div>
            </div>
          </div>
        )}

        {activeTab === 'canais' && (
          <div className="rounded-2xl border border-border-color bg-bg-surface p-5">
            <h2 className="text-sm font-bold text-text-primary">
              Estado de publicação por passo
            </h2>
            <p className="mt-1 text-xs text-text-muted">
              Enquanto <code className="text-text-muted">stock_price = bling_native</code>, passos de estoque e preço permanecem sob controle nativo do Bling.
            </p>
            <ul className="mt-3 space-y-1 text-xs text-text-muted">
              {(sheet?.storePrices.length ?? 0) === 0 && <li>Nenhum preço de loja lido para a variante padrão.</li>}
              {sheet?.storePrices.map((price) => (
                <li key={price.platform}>
                  {price.platform === 'mercadolivre' ? 'Mercado Livre' : 'Nuvemshop'}: loja {price.store_price ?? '—'} · promo {price.store_promotional_price ?? '—'}
                </li>
              ))}
            </ul>
            {pushAttempts.length === 0 ? (
              <div className="mt-4 flex items-center gap-3 text-xs text-text-muted">
                <CheckCircle2 className="h-4 w-4 text-emerald-400" />
                <span>Nenhuma tentativa de publicação registrada para este produto (modo shadow).</span>
              </div>
            ) : (
              <ul className="mt-4 space-y-2 text-xs">
                {pushAttempts.map((a) => (
                  <li key={a.id} className="rounded-lg border border-border-color bg-bg-base p-3">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-semibold text-text-primary">{a.channel} · {a.operationType}</span>
                      <span className="rounded-full border border-border-color px-2 py-0.5 text-text-primary">{a.state}</span>
                      <span className="text-text-muted">{new Date(a.createdAt).toLocaleString('pt-BR')}</span>
                    </div>
                    {a.completedSteps.length > 0 && (
                      <p className="mt-1 text-emerald-300">Passos confirmados: {a.completedSteps.join(' → ')}</p>
                    )}
                    {a.failureReason && (
                      <p className="mt-1 text-amber-300">
                        {a.failedStep ? `Passo ${a.failedStep}: ` : ''}{a.failureReason}
                      </p>
                    )}
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}

        {activeTab === 'canais' && detail.qualityHistory.length > 0 && (
          <div className="rounded-2xl border border-border-color bg-bg-surface p-5">
            <div className="flex items-center gap-2 text-sm font-bold text-text-primary">
              <History className="h-4 w-4 text-text-muted" />
              <h2>Histórico Auditado de Alterações</h2>
            </div>
            <div className="mt-3 space-y-2 text-xs text-text-muted">
              <div className="rounded-lg border border-border-color bg-bg-base p-3">
                <strong>
                  {prod.last_bling_sync
                    ? new Date(prod.last_bling_sync).toLocaleString('pt-BR')
                    : 'Sem leitura registrada'}
                </strong>{' '}
                · Última leitura do cadastro no Bling v3 · Origem: <code className="text-text-primary">system</code>
              </div>
              {detail.qualityHistory.length === 0 ? (
                <p className="text-text-muted">Nenhuma alteração de conteúdo proposta ou aplicada pelo motor de qualidade.</p>
              ) : (
                detail.qualityHistory.map((h, idx) => (
                  <div key={`${h.field_name}-${idx}`} className="rounded-lg border border-border-color bg-bg-base p-3">
                    <strong>{new Date(h.created_at).toLocaleString('pt-BR')}</strong> · Campo <code>{h.field_name}</code> · Decisão{' '}
                    <strong>{h.decision}</strong> ({h.mode === 'shadow' ? 'simulação, não aplicada' : h.applied ? 'aplicada' : 'não aplicada'})
                    <div className="mt-1 grid gap-1 sm:grid-cols-2">
                      <span className="text-text-muted">Anterior: {h.old_value ?? '(vazio)'}</span>
                      <span className="text-emerald-300">Proposto: {h.new_value ?? '(vazio)'}</span>
                    </div>
                    <span className="text-text-muted">Origem: {h.source}</span>
                  </div>
                ))
              )}
            </div>
          </div>
        )}
      </section>
      <Toaster
        toasts={toasts}
        onDismiss={(id) => setToasts((prev) => prev.filter((toast) => toast.id !== id))}
      />
    </main>
  );
}

export default function Page({ params }: { params: Promise<{ id: string }> }) {
  const { id } = React.use(params);
  return (
    <React.Suspense fallback={<main className="px-6 py-8 text-sm text-text-muted">Carregando ficha...</main>}>
      <FichaUnicaProdutoPage erpId={id} />
    </React.Suspense>
  );
}
