'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { Tooltip } from '@base-ui/react/tooltip';
import {
  Activity,
  Boxes,
  ChevronRight,
  Gauge,
  Info,
  Layers,
  Link2,
  ListChecks,
  RefreshCw,
  Share2,
  Sparkles,
  Zap,
  type LucideIcon,
} from 'lucide-react';
import { Toaster, ToastMessage } from '../components/toaster';
import { fetchOperationalState, OperationalStatePayload } from '../utils/operational-state';
import { apiFetch } from '../utils/api-client';
import { GeminiUsage, GeminiUsageLine, geminiUsageAlert } from '../components/home/gemini-usage';
import { useCurrentRole } from '../components/app-shell';
import { BrandLogo } from '../components/brand-logo';
import { Button } from '../components/ui/button';
import { MetricValue } from '../components/ui/metric-value';
import { MountedOverlay } from '../components/ui/overlay';
import {
  activityView,
  CoverageFunnel,
  DashCard,
  formatCount,
  FunnelStage,
  healthToneOf,
  ProgressBar,
  resultBadge,
} from '../components/home/cockpit';
import { GoLiveStatus, GoLiveStrip } from '../components/home/go-live-strip';

interface ChannelEntry {
  id: string;
  name: string;
  enabled: boolean;
  connected: boolean;
  statusLabel: string;
  linkedCount: number;
  pausedReason?: string | null;
}

interface CatalogHome {
  cards: {
    products: { value: number; href: string };
    ready: { value: number; href: string };
    incomplete: { value: number; href: string };
    publicationsToday: { value: number; sent: number; failed: number; queued: number; href: string };
  };
  completenessPct: number;
  totalVariants?: number;
  activeChannels?: ChannelEntry[];
  gaps: { missingSku: number; missingCategory: number; missingCover: number; missingNcm?: number };
  categoryCoverage?: {
    productsWithErpCategory: number;
    referencedCategories: number;
    linkedReferencedCategories: number;
    unlinkedReferencedCategories: number;
  };
  lastBlingSync?: string | null;
  linkedNuvemshop?: number;
  linkedMercadoLivre?: number;
  fiscal?: { awaitingNcm: number };
  readiness?: { averageScore: number; readyToPublish: number };
  livePublishing?: boolean;
  channels: Array<{ provider: string }>;
}

interface AiBacklog {
  totalActive: number;
  pendingSuggestions: number;
  backlog: number;
  progressPct: number;
}

interface SyncStatus {
  status: 'idle' | 'processing' | 'completed' | 'failed';
  total: number;
  processed: number;
  page?: number;
  lastCompletedPage?: number;
  errorMessage?: string | null;
}

const HEALTH_TARGET = 80;
const ACTIVITY_LIMIT = 5;

/** Ação recomendada: linha grande, verbo + consequência, mesmo peso para as três. */
function ActionRow({
  icon: Icon,
  label,
  hint,
  href,
  busy,
  onClick,
}: {
  icon: LucideIcon;
  label: string;
  hint: string;
  href?: string;
  busy?: boolean;
  onClick?: () => void;
}) {
  const body = (
    <>
      <Icon className={`h-5 w-5 shrink-0 text-text-muted ${busy ? 'animate-pulse' : ''}`} aria-hidden />
      <span className="min-w-0 flex-1 text-left">
        <span className="block text-sm font-semibold text-text-primary">{label}</span>
        <span className="block text-xs font-normal text-text-muted">{hint}</span>
      </span>
      <ChevronRight className="h-4 w-4 shrink-0 text-text-muted" aria-hidden />
    </>
  );
  const className =
    'flex min-h-14 w-full items-center gap-3 rounded-lg border border-border-color/60 px-4 py-3 transition-colors hover:bg-[rgb(var(--control-bg))] disabled:opacity-50 dark:border-white/[0.08]';
  return href ? (
    <Link href={href} className={className}>{body}</Link>
  ) : (
    <button type="button" onClick={onClick} disabled={busy} aria-busy={busy} className={className}>
      {body}
    </button>
  );
}

function ChannelPausedNote({ channel }: { channel: ChannelEntry }) {
  return (
    <span className="flex items-center gap-2">
      <BrandLogo id={channel.id} name={channel.name} size={16} />
      <span className="text-text-primary">{channel.name}</span>
      <span>· {channel.statusLabel}</span>
      {channel.pausedReason && (
        <Tooltip.Root>
          <Tooltip.Trigger
            delay={200}
            render={<button type="button" aria-label={`Por que ${channel.name} está ${channel.statusLabel.toLowerCase()}?`} />}
            className="inline-flex h-6 w-6 min-h-0 min-w-0 items-center justify-center rounded text-text-muted hover:text-text-primary"
          >
            <Info className="h-4 w-4" aria-hidden />
          </Tooltip.Trigger>
          <Tooltip.Portal>
            <Tooltip.Positioner side="top" sideOffset={8} className="z-[70]">
              <Tooltip.Popup className="ui-tooltip max-w-[calc(100vw-32px)] rounded-lg border border-border-color bg-bg-surface px-3 py-2 text-xs leading-relaxed text-text-primary shadow-lg">
                {channel.pausedReason}
              </Tooltip.Popup>
            </Tooltip.Positioner>
          </Tooltip.Portal>
        </Tooltip.Root>
      )}
    </span>
  );
}

export default function HomePage() {
  const { hasRole } = useCurrentRole();
  const isAdmin = hasRole('admin');
  const [state, setState] = useState<OperationalStatePayload | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [catalogHome, setCatalogHome] = useState<CatalogHome | null>(null);
  const [catalogHomeError, setCatalogHomeError] = useState<string | null>(null);
  const [forbidden, setForbidden] = useState(false);
  const [syncStatus, setSyncStatus] = useState<SyncStatus | null>(null);
  const [syncStarting, setSyncStarting] = useState(false);
  const [reconciling, setReconciling] = useState(false);
  const [erpEnriching, setErpEnriching] = useState(false);
  const [aiConfirmOpen, setAiConfirmOpen] = useState(false);
  const [aiStarting, setAiStarting] = useState(false);
  const [toasts, setToasts] = useState<ToastMessage[]>([]);
  const [aiBacklog, setAiBacklog] = useState<AiBacklog | null>(null);
  const [geminiUsage, setGeminiUsage] = useState<GeminiUsage | null>(null);
  const usageAlertShown = useRef(false);
  const [goLive, setGoLive] = useState<GoLiveStatus | null>(null);
  const [pilotBusy, setPilotBusy] = useState(false);

  const toast = useCallback((variant: ToastMessage['variant'], title: string, body?: string) => {
    setToasts((current) => [...current, { id: `toast-${Date.now()}-${current.length}`, variant, title, body }]);
  }, []);

  const pullSyncStatus = async () => {
    try {
      setSyncStatus(await apiFetch<SyncStatus>('/api/admin/sync-status'));
    } catch {
      // Operador sem a rota de admin continua vendo a tela sem o banner de sincronização.
    }
  };

  const loadState = async () => {
    setLoading(true);
    const [operational, home, backlog, pilot, usage] = await Promise.allSettled([
      fetchOperationalState(),
      apiFetch<CatalogHome>('/api/catalog/home'),
      apiFetch<AiBacklog>('/api/ai/backlog'),
      apiFetch<GoLiveStatus>('/api/pilot/status'),
      apiFetch<GeminiUsage>('/api/admin/ai/usage'),
    ]);
    setState(operational.status === 'fulfilled' ? operational.value : null);
    setLoadError(operational.status === 'fulfilled' ? null : 'Não foi possível ler o banco. Nenhum número de exemplo é exibido.');
    setCatalogHome(home.status === 'fulfilled' ? home.value : null);
    setCatalogHomeError(home.status === 'fulfilled' ? null : 'Não foi possível ler os indicadores do catálogo.');
    // Viewer sem permissão não vê backlog nem Go-Live.
    setAiBacklog(backlog.status === 'fulfilled' ? backlog.value : null);
    setGoLive(pilot.status === 'fulfilled' ? pilot.value : null);
    const usageValue = usage.status === 'fulfilled' ? usage.value : null;
    setGeminiUsage(usageValue);
    const usageAlert = usageValue ? geminiUsageAlert(usageValue) : null;
    if (usageAlert && !usageAlertShown.current) {
      usageAlertShown.current = true;
      toast('warning', usageAlert.title, usageAlert.body);
    }
    setLoading(false);
  };

  useEffect(() => {
    void loadState();
    void pullSyncStatus();
    setForbidden(new URLSearchParams(window.location.search).get('erro') === '403');
    const timer = window.setInterval(() => void pullSyncStatus(), 2000);
    return () => window.clearInterval(timer);
  }, []);

  const startSync = async () => {
    setSyncStarting(true);
    try {
      await apiFetch('/api/admin/sync-full', { method: 'POST' });
      toast('success', 'Sincronização do Bling iniciada', 'A tela continua livre enquanto o HUB lê o catálogo.');
      await pullSyncStatus();
    } catch {
      toast('warning', 'Não foi possível iniciar a sincronização');
    } finally {
      setSyncStarting(false);
    }
  };

  const startReconcile = async () => {
    setReconciling(true);
    try {
      await apiFetch('/api/admin/reconcile-now', { method: 'POST' });
      toast('success', 'Sincronização de vínculos iniciada', 'O HUB busca cada anúncio pelo SKU e grava o vínculo.');
    } catch {
      toast('warning', 'Não foi possível sincronizar os vínculos');
    } finally {
      setReconciling(false);
    }
  };

  const startErpEnrichment = async () => {
    setErpEnriching(true);
    try {
      await apiFetch('/api/admin/enrich-catalog', { method: 'POST' });
      toast('success', 'Cópia de imagens e NCM do ERP iniciada');
    } catch {
      toast('warning', 'Não foi possível copiar dados do ERP');
    } finally {
      setErpEnriching(false);
    }
  };

  const startAiBatch = async () => {
    setAiStarting(true);
    try {
      const result = await apiFetch<{ queued: number }>('/api/admin/ai/enrich-batch-catalog', { method: 'POST' });
      toast('success', `${formatCount(result.queued)} produtos enviados para a IA`, 'As sugestões aparecem em Aprovação IA; nada vai ao Bling sem aprovação.');
      setAiBacklog(await apiFetch<AiBacklog>('/api/ai/backlog').catch(() => aiBacklog));
    } catch {
      toast('warning', 'Não foi possível enviar o lote para a IA');
    } finally {
      setAiStarting(false);
    }
  };

  const runPilotAction = async (action: 'start' | 'expand' | 'stop') => {
    if (action === 'stop' && !window.confirm('Encerrar o piloto? A publicação real é desligada.')) return;
    setPilotBusy(true);
    try {
      if (action === 'start') {
        const result = await apiFetch<{ skus: string[] }>('/api/admin/pilot/start', { method: 'POST' });
        toast('success', `Piloto iniciado com ${formatCount(result.skus.length)} SKU(s)`, 'Publicação real ligada só para o piloto. Acompanhe em Problemas por 48h.');
      } else if (action === 'expand') {
        const result = await apiFetch<{ skus: string[]; added: string[] }>('/api/admin/pilot/expand', { method: 'POST' });
        toast('success', `Piloto expandido: +${formatCount(result.added.length)} SKU(s)`, result.added.join(', '));
      } else {
        await apiFetch('/api/admin/pilot/stop', { method: 'POST' });
        toast('warning', 'Piloto encerrado — publicação real desligada');
      }
      setGoLive(await apiFetch<GoLiveStatus>('/api/pilot/status'));
    } catch (error) {
      toast('warning', error instanceof Error ? error.message : 'Falha na ação do piloto');
    } finally {
      setPilotBusy(false);
    }
  };

  const ready = !loading && Boolean(catalogHome);
  const products = catalogHome?.cards.products.value ?? state?.kpis.monitoredProducts.value ?? 0;
  const totalVariants = catalogHome?.totalVariants ?? 0;
  const healthScore = catalogHome?.readiness?.averageScore ?? catalogHome?.completenessPct ?? 0;
  const readyCatalog = catalogHome?.cards.ready.value ?? catalogHome?.readiness?.readyToPublish ?? 0;
  const missingSku = catalogHome?.gaps.missingSku ?? state?.emptySkuCount ?? 0;
  const missingCover = catalogHome?.gaps.missingCover ?? 0;
  const missingNcm = catalogHome?.gaps.missingNcm ?? catalogHome?.fiscal?.awaitingNcm ?? 0;
  const missingCategory = catalogHome?.gaps.missingCategory ?? 0;
  const pendingSuggestions = aiBacklog?.pendingSuggestions ?? goLive?.ai.pendingSuggestions ?? 0;

  const nuvemshopLinked = catalogHome?.linkedNuvemshop ?? 0;
  const channels: ChannelEntry[] = catalogHome?.activeChannels ?? [];
  const nuvemshop = channels.find((ch) => ch.id === 'nuvemshop');
  const nuvemshopConnected = Boolean(nuvemshop?.connected ?? catalogHome?.channels?.some((ch) => ch.provider === 'nuvemshop'));
  const otherChannels = channels.filter((ch) => ch.id !== 'nuvemshop');
  const failedToday = catalogHome?.cards.publicationsToday.failed ?? 0;
  const nuvemshopNote = !nuvemshopConnected
    ? { ok: false, text: 'Token da loja não conectado' }
    : failedToday > 0
      ? { ok: false, text: `${formatCount(failedToday)} envio${failedToday > 1 ? 's' : ''} com erro hoje` }
      : { ok: true, text: 'Conectada, sem erros hoje' };

  const syncState = syncStatus?.status ?? 'idle';
  const syncRunning = syncState === 'processing' || syncStarting;
  const lastBlingSync = catalogHome?.lastBlingSync ? new Date(catalogHome.lastBlingSync).toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' }) : null;

  const coverage = catalogHome?.categoryCoverage;
  const funnelStages: FunnelStage[] = [
    { key: 'sku', label: 'Com SKU válido', value: Math.max(0, products - missingSku), href: '/catalogo?pendencia=sku', missingLabel: 'sem SKU' },
    { key: 'cover', label: 'Com imagem de capa', value: Math.max(0, products - missingCover), href: '/catalogo?pendencia=cover', missingLabel: 'sem capa' },
    { key: 'ncm', label: 'Com NCM válido', value: Math.max(0, products - missingNcm), href: '/catalogo?pendencia=ncm', missingLabel: 'sem NCM válido' },
    {
      key: 'category',
      label: 'Com categoria mapeada',
      value: Math.max(0, products - missingCategory),
      href: '/catalogo?pendencia=hub_category',
      missingLabel: 'sem categoria',
      description: coverage
        ? `${formatCount(coverage.linkedReferencedCategories)} de ${formatCount(coverage.referencedCategories)} categorias vinculadas no Multiloja do Bling · ${formatCount(coverage.unlinkedReferencedCategories)} pendentes`
        : undefined,
    },
  ];

  const secondaryCount = aiBacklog ? 3 : 2;

  return (
    <main className="mx-auto max-w-6xl px-6 py-8">
      {forbidden && (
        <p role="alert" className="mb-6 rounded-xl border border-rose-500/40 bg-rose-500/10 px-4 py-3 text-sm text-rose-800 dark:text-rose-100">
          Acesso negado (403). A loja de integrações é exclusiva do administrador.
        </p>
      )}

      <header className="flex flex-col justify-between gap-4 pb-6 sm:flex-row sm:items-end">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-text-primary sm:text-[28px]">Visão Geral</h1>
          <p className="mt-1 text-sm text-text-muted">
            {lastBlingSync ? `Catálogo lido do Bling em ${lastBlingSync}` : 'Catálogo, canais e prontidão para vender'}
          </p>
        </div>
        <div className="flex items-center gap-2">
          {isAdmin && (
            <Button onClick={() => void startSync()} disabled={syncRunning} aria-busy={syncRunning}>
              <RefreshCw className={`h-4 w-4 ${syncRunning ? 'animate-spin' : ''}`} aria-hidden />
              {syncRunning ? 'Sincronizando...' : 'Sincronizar Bling'}
            </Button>
          )}
          <Button size="icon" variant="ghost" onClick={() => void loadState()} aria-label="Recarregar os números da tela" title="Recarregar os números da tela">
            <RefreshCw className={`h-4 w-4 ${loading ? 'animate-spin' : ''}`} aria-hidden />
          </Button>
        </div>
      </header>

      {!state && !catalogHome && (
        <p className="mb-6 text-sm text-text-muted" role="status">
          {loading ? 'Lendo o catálogo...' : loadError}
        </p>
      )}
      {catalogHomeError && !loading && (
        <p className="mb-6 text-sm text-rose-700 dark:text-rose-200" role="alert">{catalogHomeError}</p>
      )}

      {syncState === 'processing' && (
        <p className="mb-6 rounded-xl border border-border-color bg-bg-surface px-4 py-3 text-sm text-text-primary" role="status">
          Sincronizando produtos ativos do Bling — página {formatCount(syncStatus?.page ?? 1)} ({formatCount(syncStatus?.processed ?? 0)} produtos pai verificados).
        </p>
      )}
      {syncState === 'failed' && (
        <div className="mb-6 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-600/40 bg-amber-500/10 px-4 py-3 text-sm text-amber-950 dark:text-amber-100" role="alert">
          <span>
            A sincronização do Bling parou na página {formatCount(syncStatus?.page ?? 1)} ({formatCount(syncStatus?.lastCompletedPage ?? 0)} páginas concluídas).
            {syncStatus?.errorMessage ? ` Motivo: ${syncStatus.errorMessage}` : ''}
          </span>
          {isAdmin && (
            <Button variant="primary" onClick={() => void startSync()} disabled={syncStarting}>
              Retomar sincronização
            </Button>
          )}
        </div>
      )}

      <div className="space-y-6">
        {/* Linha 1 — KPI principal */}
        <DashCard
          title="Saúde do catálogo"
          icon={Gauge}
          action={<Link href="/completude" className="text-xs font-semibold text-text-muted underline-offset-2 hover:text-text-primary hover:underline">Ver completude</Link>}
        >
          <div className="flex flex-col gap-2 sm:flex-row sm:items-baseline sm:gap-6">
            <p className="text-5xl font-bold leading-none tracking-tight text-text-primary">
              <MetricValue value={healthScore} ready={ready} suffix="%" />
            </p>
            <p className="text-sm text-text-muted">
              <span className="font-semibold tabular-nums text-text-primary">{formatCount(readyCatalog)}</span> produtos prontos para vender · meta {HEALTH_TARGET}%
            </p>
          </div>
          <div className="mt-5">
            <ProgressBar value={healthScore} label="Saúde média do catálogo" tone={healthToneOf(healthScore)} size="lg" marker={HEALTH_TARGET} />
          </div>
        </DashCard>

        {/* Linha 2 — três secundários, mesma altura */}
        <div className={`grid gap-4 sm:grid-cols-2 ${secondaryCount === 3 ? 'lg:grid-cols-3' : ''}`}>
          <DashCard
            title="Catálogo ativo"
            icon={Boxes}
            footer={<><span className="font-semibold tabular-nums text-text-primary">{formatCount(totalVariants)}</span> variações (SKUs)</>}
          >
            <Link href="/catalogo" className="rounded-lg">
              <p className="text-[32px] font-bold leading-none tracking-tight text-text-primary">
                <MetricValue value={products} ready={!loading && Boolean(catalogHome || state)} />
              </p>
              <p className="mt-2 text-sm text-text-muted">produtos ativos no HUB</p>
            </Link>
          </DashCard>

          {aiBacklog && (
            <DashCard
              title="Backlog de IA"
              icon={Sparkles}
              footer={
                <Link href="/problemas?filtro=aprovacao-ia" className="group inline-flex flex-wrap items-center gap-1">
                  <span className="font-semibold tabular-nums text-text-primary">{formatCount(aiBacklog.pendingSuggestions)}</span>
                  sugestões aguardando aprovação
                  <span className="font-semibold text-text-primary group-hover:underline">→ revisar</span>
                </Link>
              }
            >
              <p className="text-[32px] font-bold leading-none tracking-tight tabular-nums text-text-primary">
                {formatCount(aiBacklog.backlog)}
              </p>
              <p className="mt-2 text-sm text-text-muted">produtos por enriquecer</p>
              <div className="mt-auto flex items-center gap-3 pt-4">
                <div className="flex-1">
                  <ProgressBar value={aiBacklog.progressPct} label="Progresso do enriquecimento por IA" tone="neutral" />
                </div>
                <span className="text-xs tabular-nums text-text-muted">{aiBacklog.progressPct.toLocaleString('pt-BR')}%</span>
              </div>
              {geminiUsage && <GeminiUsageLine usage={geminiUsage} />}
            </DashCard>
          )}

          <DashCard
            title="Canais"
            icon={Share2}
            className={secondaryCount === 3 ? 'sm:col-span-2 lg:col-span-1' : ''}
            action={<Link href="/canais" className="text-xs font-semibold text-text-muted underline-offset-2 hover:text-text-primary hover:underline">Gerenciar</Link>}
            footer={
              otherChannels.length > 0 ? (
                <ul className="space-y-1">
                  {otherChannels.map((ch) => (
                    <li key={ch.id}>
                      {ch.enabled ? (
                        <span className="flex items-center gap-2">
                          <BrandLogo id={ch.id} name={ch.name} size={16} />
                          <span className="text-text-primary">{ch.name}</span>
                          <span className="tabular-nums">· {formatCount(ch.linkedCount)} vinculados</span>
                        </span>
                      ) : (
                        <ChannelPausedNote channel={ch} />
                      )}
                    </li>
                  ))}
                </ul>
              ) : undefined
            }
          >
            <Link href="/canais" className="rounded-lg">
              <p className="text-[32px] font-bold leading-none tracking-tight text-text-primary">
                <MetricValue value={nuvemshopLinked} ready={ready} />
              </p>
              <p className="mt-2 flex items-center gap-2 text-sm text-text-muted">
                <BrandLogo id="nuvemshop" name="Nuvemshop" size={16} />
                vinculados na Nuvemshop
              </p>
            </Link>
            <p className={`mt-auto flex items-center gap-1.5 pt-4 text-xs ${nuvemshopNote.ok ? 'text-emerald-700 dark:text-[#52dc86]' : 'text-amber-700 dark:text-[#f2a65a]'}`}>
              <span aria-hidden className={`h-1.5 w-1.5 rounded-full ${nuvemshopNote.ok ? 'bg-emerald-600 dark:bg-[#3ecf74]' : 'bg-amber-500'}`} />
              {nuvemshopNote.text}
            </p>
          </DashCard>
        </div>

        {/* Linha 3 — Go-Live */}
        {goLive && (
          <GoLiveStrip
            status={goLive}
            pendingSuggestions={pendingSuggestions}
            canAct={isAdmin}
            busy={pilotBusy}
            onStart={() => void runPilotAction('start')}
            onExpand={() => void runPilotAction('expand')}
            onStop={() => void runPilotAction('stop')}
          />
        )}

        {/* Linha 4 — diagnóstico + ações */}
        <div className="grid gap-4 lg:grid-cols-[minmax(0,3fr)_minmax(0,2fr)]">
          <DashCard title="Cobertura do catálogo" icon={Layers}>
            <p className="-mt-2 mb-5 text-xs text-text-muted">Cada etapa contra o catálogo ativo. Clique para abrir a lista filtrada.</p>
            <CoverageFunnel total={products} stages={funnelStages} />
          </DashCard>

          <DashCard
            title="Ações recomendadas"
            icon={Zap}
            footer={
              isAdmin ? (
                <button
                  type="button"
                  onClick={() => void startErpEnrichment()}
                  disabled={erpEnriching}
                  className="min-h-0 font-semibold text-text-muted underline-offset-2 hover:text-text-primary hover:underline disabled:opacity-50"
                >
                  {erpEnriching ? 'Copiando do ERP...' : 'Copiar imagens e NCM do ERP'}
                </button>
              ) : undefined
            }
          >
            <div className="space-y-3">
              {isAdmin && (
                <ActionRow
                  icon={Sparkles}
                  label="Enriquecer com IA"
                  hint="Lote de 5.000 · NCM, descrição, SEO, nome e atributos"
                  busy={aiStarting}
                  onClick={() => setAiConfirmOpen(true)}
                />
              )}
              <ActionRow
                icon={ListChecks}
                label="Revisar aprovação IA"
                hint="Aprove em lote; grava no Bling a 3 req/s"
                href="/problemas?filtro=aprovacao-ia"
              />
              {isAdmin && (
                <ActionRow
                  icon={Link2}
                  label={reconciling ? 'Sincronizando vínculos...' : 'Sincronizar vínculos'}
                  hint="Encontra o anúncio pelo SKU e grava o vínculo"
                  busy={reconciling}
                  onClick={() => void startReconcile()}
                />
              )}
            </div>
          </DashCard>
        </div>

        {/* Linha 5 — atividade recente */}
        {state && (
          <DashCard
            title="Atividade recente"
            icon={Activity}
            action={<Link href="/auditoria" className="text-xs font-semibold text-text-muted underline-offset-2 hover:text-text-primary hover:underline">Ver auditoria</Link>}
          >
            <div className="overflow-x-auto" tabIndex={0} role="region" aria-label="Tabela de atividade recente">
              <table className="w-full text-left text-xs">
                <thead className="border-b border-border-color/60 text-text-muted dark:border-white/10">
                  <tr>
                    <th className="pb-2 pr-4 font-medium">Origem</th>
                    <th className="px-4 pb-2 font-medium">Evento</th>
                    <th className="px-4 pb-2 font-medium">Recurso</th>
                    <th className="px-4 pb-2 font-medium">Resultado</th>
                    <th className="pb-2 pl-4 text-right font-medium">Quando</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-border-color/50 dark:divide-white/[0.06]">
                  {state.recentWebhooks.length === 0 && (
                    <tr>
                      <td colSpan={5} className="py-6 text-sm text-text-muted">
                        Nenhum evento recente. Os eventos do Bling e dos canais aparecem aqui.
                      </td>
                    </tr>
                  )}
                  {state.recentWebhooks.slice(0, ACTIVITY_LIMIT).map((wh) => {
                    const badge = resultBadge(wh.status, wh.ignore_reason);
                    const view = activityView(wh.event_type, badge.failed);
                    const EventIcon = view.icon;
                    const BadgeIcon = badge.icon;
                    return (
                      <tr key={wh.id}>
                        <td className="py-2.5 pr-4 capitalize text-text-muted">{wh.source}</td>
                        <td className="px-4 py-2.5">
                          <span className="inline-flex items-center gap-2 text-text-primary">
                            <EventIcon className={`h-4 w-4 shrink-0 ${view.iconClass}`} aria-hidden />
                            {view.label}
                          </span>
                        </td>
                        <td className="px-4 py-2.5 font-mono tabular-nums text-text-primary">{wh.resource_id}</td>
                        <td className="px-4 py-2.5">
                          <span className={`inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-xs font-medium ${badge.className}`}>
                            <BadgeIcon className="h-3 w-3" aria-hidden />
                            {badge.label}
                          </span>
                        </td>
                        <td className="py-2.5 pl-4 text-right tabular-nums text-text-muted">
                          {wh.processed_at ? new Date(wh.processed_at).toLocaleString('pt-BR') : 'Na fila'}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </DashCard>
        )}
      </div>

      {aiConfirmOpen && (
        <MountedOverlay label="Enriquecer com IA" onDismiss={() => setAiConfirmOpen(false)} className="max-w-md p-6">
          {(close) => (
            <div>
              <h2 className="text-base font-semibold text-text-primary">Enriquecer 5.000 produtos com IA</h2>
              <p className="mt-2 text-sm text-text-muted">
                Gera sugestões de NCM, descrição, SEO, nome e atributos para os produtos mais relevantes. Nada vai ao Bling sem a sua aprovação.
              </p>
              <dl className="mt-4 grid grid-cols-2 gap-3 text-sm">
                <div className="rounded-lg border border-border-color/60 px-3 py-2 dark:border-white/[0.08]">
                  <dt className="text-xs text-text-muted">Custo estimado</dt>
                  <dd className="font-semibold tabular-nums text-text-primary">~US$ 1,50</dd>
                </div>
                <div className="rounded-lg border border-border-color/60 px-3 py-2 dark:border-white/[0.08]">
                  <dt className="text-xs text-text-muted">Tempo estimado</dt>
                  <dd className="font-semibold text-text-primary">2 a 4 horas</dd>
                </div>
              </dl>
              <div className="mt-6 flex justify-end gap-2">
                <Button onClick={close}>Cancelar</Button>
                <Button variant="primary" onClick={() => { close(); void startAiBatch(); }}>
                  Confirmar e iniciar
                </Button>
              </div>
            </div>
          )}
        </MountedOverlay>
      )}

      <Toaster toasts={toasts} onDismiss={(id) => setToasts((current) => current.filter((item) => item.id !== id))} />
    </main>
  );
}
