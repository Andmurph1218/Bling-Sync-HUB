'use client';

import React, { Suspense, useCallback, useEffect, useMemo, useState } from 'react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { AlertTriangle, Archive, Download, RefreshCw, RotateCw, Sparkles } from 'lucide-react';
import { API_BASE_URL, apiFetch } from '../../utils/api-client';
import { BrandLogo } from '../../components/brand-logo';
import { useCurrentRole } from '../../components/app-shell';
import { AiApprovalPanel } from '../../components/problems/ai-approval-panel';
import { SaneamentoPanel } from '../../components/problems/saneamento-panel';
import { BrokenFormatPanel } from '../../components/problems/broken-format-panel';
import { ProblemDataGrid } from '../../components/problems/problem-data-grid';
import { ProblemLogDrawer } from '../../components/problems/problem-log-drawer';
import { ERP_SYNC_GROUP, ProblemGroup, ProblemSelection, ProblemType } from '../../components/problems/types';

type Filter = ProblemType | 'todos' | 'duplicidades' | 'divergencias' | 'aprovacao-ia' | 'saneamento' | 'quebrados';

interface DivergenceItem {
  id: string;
  erpId: string;
  sku: string;
  name: string;
  marketplace: string;
  message: string;
}

interface DuplicateItem {
  id: string;
  productId: string;
  sku: string;
  name: string;
  conflictType: 'erp_sku' | 'erp_ean' | 'marketplace';
  label: string;
}

interface PanelPayload {
  groups: ProblemGroup[];
  counts: Record<Filter, number>;
}

interface BatchStatus {
  id: string;
  status: 'queued' | 'running' | 'done' | 'failed';
  total: number;
  processed: number;
  rows_error: number;
}

interface DeadLetter {
  id: string;
  queue: string;
  label: string;
  error: string;
  attempts: number;
}

/** Agrupa cartas por fila + primeira linha do erro: uma falha repetida vira 1 card. */
interface DeadLetterGroup {
  queue: string;
  label: string;
  error: string;
  count: number;
  attempts: number;
}

function groupDeadLetters(letters: DeadLetter[]): DeadLetterGroup[] {
  const groups = new Map<string, DeadLetterGroup>();
  for (const letter of letters) {
    const errorKey = (letter.error ?? 'erro desconhecido').split('\n')[0].trim().slice(0, 140);
    const key = `${letter.queue}|${errorKey}`;
    const group = groups.get(key) ?? {
      queue: letter.queue,
      label: letter.label || letter.queue,
      error: errorKey,
      count: 0,
      attempts: 0,
    };
    group.count += 1;
    group.attempts += letter.attempts;
    groups.set(key, group);
  }
  return [...groups.values()].sort((a, b) => b.count - a.count);
}

interface QueueMetric {
  queue: string;
  label: string;
  waiting: number;
  active: number;
  failed: number;
  latencyMs: number | null;
  available: boolean;
}

interface QueueObservability {
  queues: QueueMetric[];
  syncAlert: { failedForMs: number; message: string; error: string | null } | null;
  stuckPublishes: Array<{ id: string; sku: string; channel: string; stuckForMs: number }>;
}

function stuckPublishMessage(count: number): string {
  if (count === 1) {
    return '1 envio estava travado em processamento por mais de 15 minutos e foi marcado como falha para reprocessar.';
  }
  return `${count.toLocaleString('pt-BR')} envios estavam travados em processamento por mais de 15 minutos e foram marcados como falha para reprocessar.`;
}

function latencyLabel(ms: number | null): string {
  if (ms === null) return '—';
  if (ms < 1000) return `${ms.toLocaleString('pt-BR')} ms`;
  return `${(ms / 1000).toLocaleString('pt-BR', { maximumFractionDigits: 1 })} s`;
}

const FILTERS: Array<{ type: Filter; label: string }> = [
  { type: 'todos', label: 'Todos' },
  { type: 'estoque', label: 'Problemas de Estoque' },
  { type: 'preco', label: 'Problemas de Preço' },
  { type: 'anuncio', label: 'Problemas de Anúncio' },
  { type: 'cadastro', label: 'Problemas de Cadastro' },
  { type: 'duplicidades', label: 'Duplicidades' },
  { type: 'divergencias', label: 'Divergências de Canal' },
  { type: 'aprovacao-ia', label: 'Aprovação IA' },
  { type: 'saneamento', label: 'Saneamento do Catálogo' },
  { type: 'quebrados', label: 'Cadastro Quebrado no Bling' },
];

const SYSTEMIC_THRESHOLD = 100;

/** Sincroniza ?filtro= da URL (links da sidebar) com a aba ativa. */
function FiltroParamSync({ onFiltro }: { onFiltro: (filter: Filter) => void }) {
  const params = useSearchParams();
  useEffect(() => {
    const value = params.get('filtro');
    if (value && FILTERS.some((item) => item.type === value)) {
      onFiltro(value as Filter);
    }
  }, [params, onFiltro]);
  return null;
}

function systemicMessage(group: ProblemGroup): string {
  if (group.key === ERP_SYNC_GROUP) {
    return "Falha Sistêmica Detectada: O job de leitura de estoque parece estar parado. Verifique a conexão com o Bling ou clique em 'Reprocessar Todos'.";
  }
  const fix = group.action === 'erp' ? "clique em 'Corrigir no ERP'" : "clique em 'Reprocessar Todos'";
  return `Falha Sistêmica Detectada: ${group.count.toLocaleString('pt-BR')} itens com o mesmo erro (${group.message}). Verifique a conexão com ${group.channel} ou ${fix}.`;
}

export default function ProblemasPage() {
  const { hasRole } = useCurrentRole();
  const canWrite = hasRole('operator', 'admin');
  const canSyncErp = hasRole('admin');
  const [panel, setPanel] = useState<PanelPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState<Filter>('todos');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [importFilter, setImportFilter] = useState<{ sku: string; file: string } | null>(null);
  const [selectedGroups, setSelectedGroups] = useState<Set<string>>(new Set());
  const [selectedItems, setSelectedItems] = useState<Map<string, string>>(new Map());
  const [drawer, setDrawer] = useState<{ itemId: string | null; group: ProblemGroup | null } | null>(null);
  const [batch, setBatch] = useState<BatchStatus | null>(null);
  const [duplicates, setDuplicates] = useState<DuplicateItem[]>([]);
  const [divergences, setDivergences] = useState<DivergenceItem[]>([]);
  const [deadLetters, setDeadLetters] = useState<DeadLetter[]>([]);
  const [queues, setQueues] = useState<QueueObservability | null>(null);
  const [queueAction, setQueueAction] = useState<string | null>(null);
  const [, setAiPending] = useState<number>(0);
  const [aiBusy, setAiBusy] = useState(false);
  const [aiConfirmOpen, setAiConfirmOpen] = useState(false);
  const [aiQueue, setAiQueue] = useState<{ waiting: number; active: number; failed: number } | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    let panelFailed = false;
    let duplicatesFailed = false;
    let divergencesFailed = false;
    try {
      setPanel(await apiFetch<PanelPayload>('/api/problems/panel'));
    } catch {
      panelFailed = true;
    }
    try {
      setDuplicates((await apiFetch<{ items: DuplicateItem[] }>('/api/duplicates')).items);
    } catch {
      duplicatesFailed = true;
    }
    try {
      setDivergences((await apiFetch<{ items: DivergenceItem[] }>('/api/divergences')).items);
    } catch {
      divergencesFailed = true;
    }
    try {
      setDeadLetters((await apiFetch<{ items: DeadLetter[] }>('/api/dead-letters')).items);
    } catch {
      setDeadLetters([]);
    }
    try {
      setQueues(await apiFetch<QueueObservability>('/api/ops/queues'));
    } catch {
      setQueues(null);
    }
    try {
      const ai = await apiFetch<{ counts: Record<string, number> | null }>(
        '/api/admin/ai/suggestions?status=pending&pageSize=1'
      );
      setAiPending(Object.values(ai.counts ?? {}).reduce((sum, n) => sum + n, 0));
    } catch {
      // Contagem da aba IA vive no próprio painel; falha aqui não bloqueia o resto.
    }
    setError(panelFailed || duplicatesFailed || divergencesFailed ? 'Não foi possível ler as exceções do HUB.' : null);
    setLoading(false);
  }, []);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const sku = params.get('q');
    const file = params.get('importacao');
    if (sku || file) setImportFilter({ sku: sku ?? '', file: file ?? '' });
    void load();
  }, [load]);

  /** Troca de aba também espelha ?filtro= na URL (deep link da sidebar). */
  const selectFilter = useCallback((next: Filter) => {
    setFilter(next);
    const params = new URLSearchParams(window.location.search);
    if (next === 'todos') params.delete('filtro');
    else params.set('filtro', next);
    window.history.replaceState(null, '', `${window.location.pathname}${params.size > 0 ? `?${params.toString()}` : ''}`);
  }, []);

  useEffect(() => {
    if (!batch || batch.status === 'done' || batch.status === 'failed') return;
    const timer = window.setTimeout(() => {
      void apiFetch<BatchStatus>(`/api/catalog/batch-jobs/${batch.id}`)
        .then((next) => {
          setBatch(next);
          if (next.status === 'done') void load();
        })
        .catch(() => setBatch(null));
    }, 1500);
    return () => window.clearTimeout(timer);
  }, [batch, load]);

  const visible = useMemo(
    () => (panel?.groups ?? []).filter((group) => filter === 'todos' || group.type === filter),
    [panel, filter]
  );
  const deadLetterGroups = useMemo(() => groupDeadLetters(deadLetters), [deadLetters]);
  const systemic = visible.filter((group) => group.count > SYSTEMIC_THRESHOLD).sort((a, b) => b.count - a.count)[0];

  const clearSelection = () => {
    setSelectedGroups(new Set());
    setSelectedItems(new Map());
  };

  const selection = (): ProblemSelection => ({
    groupKeys: [...selectedGroups],
    itemIds: [...selectedItems.keys()],
  });

  const selectedTotal =
    (panel?.groups ?? []).filter((group) => selectedGroups.has(group.key)).reduce((sum, group) => sum + group.count, 0) +
    selectedItems.size;

  const toggleGroup = (key: string) => {
    setSelectedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
    setSelectedItems((prev) => new Map([...prev].filter(([, groupKey]) => groupKey !== key)));
  };

  const toggleItem = (id: string, groupKey: string) => {
    setSelectedItems((prev) => {
      const next = new Map(prev);
      if (next.has(id)) next.delete(id);
      else next.set(id, groupKey);
      return next;
    });
  };

  const toggleAll = () => {
    const everyVisible = visible.length > 0 && visible.every((group) => selectedGroups.has(group.key));
    setSelectedGroups(everyVisible ? new Set() : new Set(visible.map((group) => group.key)));
    setSelectedItems(new Map());
  };

  const reprocess = async (target: Partial<ProblemSelection>) => {
    setNotice(null);
    try {
      const started = await apiFetch<{ batchJobId: string; total: number }>('/api/problems/reprocess', {
        method: 'POST',
        json: { groupKeys: target.groupKeys ?? [], itemIds: target.itemIds ?? [] },
      });
      setBatch({ id: started.batchJobId, status: 'queued', total: started.total, processed: 0, rows_error: 0 });
    } catch {
      setNotice('Não foi possível iniciar o reprocessamento.');
    }
  };

  const dismiss = async () => {
    if (!window.confirm(`Ignorar ${selectedTotal.toLocaleString('pt-BR')} erro(s)? Eles saem deste painel, mas o dado continua igual no ERP.`)) {
      return;
    }
    try {
      const result = await apiFetch<{ dismissed: number }>('/api/problems/dismiss', { method: 'POST', json: selection() });
      setNotice(`${result.dismissed.toLocaleString('pt-BR')} erro(s) ignorado(s).`);
      clearSelection();
      await load();
    } catch {
      setNotice('Não foi possível ignorar os erros selecionados.');
    }
  };

  const exportCsv = async () => {
    try {
      const response = await fetch(`${API_BASE_URL}/api/problems/export.csv`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(selection()),
      });
      if (!response.ok) throw new Error('export_failed');
      const url = URL.createObjectURL(await response.blob());
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = 'erros-integracao.csv';
      anchor.click();
      URL.revokeObjectURL(url);
    } catch {
      setNotice('Não foi possível exportar a lista de erros.');
    }
  };

  const dismissQueue = async (queue: string) => {
    setQueueAction(queue);
    setNotice(null);
    try {
      const result = await apiFetch<{ dismissed: number; failedJobsRemoved: number }>(
        '/api/dead-letters/dismiss-queue',
        { method: 'POST', json: { queue } }
      );
      setNotice(
        `${result.dismissed.toLocaleString('pt-BR')} erro(s) limpos` +
          (result.failedJobsRemoved > 0 ? ` e ${result.failedJobsRemoved} jobs falhos removidos da fila.` : '.')
      );
      await load();
    } catch {
      setNotice('Não foi possível limpar os erros desta fila.');
    } finally {
      setQueueAction(null);
    }
  };

  const replayQueue = async (queue: string) => {
    setQueueAction(queue);
    setNotice(null);
    try {
      const result = await apiFetch<{ replayed: number; results: Array<{ ok: boolean }> }>(
        '/api/dead-letters/replay-queue',
        { method: 'POST', json: { queue } }
      );
      setNotice(`${result.replayed.toLocaleString('pt-BR')} item(ns) reprocessados. Falhas voltam para esta lista.`);
      await load();
    } catch {
      setNotice('Não foi possível reprocessar a fila.');
    } finally {
      setQueueAction(null);
    }
  };

  const resolveDuplicate = async (item: DuplicateItem) => {
    const marketplace = item.conflictType === 'marketplace';
    const question = marketplace
      ? `Vincular ${item.sku} ao anúncio existente? O HUB não cria outro anúncio.`
      : `Arquivar ${item.sku} como duplicado do ERP? O cadastro sai do catálogo ativo.`;
    if (!window.confirm(question)) return;
    try {
      await apiFetch(`/api/duplicates/${item.id}/resolve`, {
        method: 'POST',
        json: { action: marketplace ? 'link' : 'archive' },
      });
      setNotice(marketplace ? 'Anúncio existente vinculado.' : 'Produto arquivado como duplicado.');
      await load();
    } catch {
      setNotice('Não foi possível resolver esta duplicidade.');
    }
  };

  const pollAiQueue = useCallback(async () => {
    try {
      const health = await apiFetch<{
        available: boolean;
        counts: Record<string, number>;
      }>('/api/admin/ai/queue-health');
      if (health.available) {
        const counts = health.counts ?? {};
        setAiQueue({
          waiting: counts.waiting ?? 0,
          active: counts.active ?? 0,
          failed: counts.failed ?? 0,
        });
      }
    } catch {
      // Sem permissão ou Redis fora — a barra simplesmente não aparece.
    }
  }, []);

  useEffect(() => {
    void pollAiQueue();
    const timer = setInterval(() => void pollAiQueue(), 15_000);
    return () => clearInterval(timer);
  }, [pollAiQueue]);

  const startAiBatch = async () => {
    setAiConfirmOpen(false);
    setAiBusy(true);
    setNotice(null);
    try {
      const result = await apiFetch<{ accepted: true; queued: number }>('/api/admin/ai/enrich-batch-catalog', { method: 'POST' });
      setNotice(
        `${result.queued.toLocaleString('pt-BR')} produtos enviados para a IA (NCM, descrição, SEO, nome e atributos).`
      );
      selectFilter('aprovacao-ia');
      void pollAiQueue();
    } catch {
      setNotice('Não foi possível enviar o lote para a IA.');
    } finally {
      setAiBusy(false);
    }
  };

  const batchDone = batch?.status === 'done' || batch?.status === 'failed';

  return (
    <main className="mx-auto max-w-7xl px-6 py-8 pb-28">
      <Suspense fallback={null}>
        <FiltroParamSync onFiltro={setFilter} />
      </Suspense>
      <header className="flex flex-col justify-between gap-4 border-b border-border-color pb-6 lg:flex-row lg:items-center">
        <div>
          <h1 className="text-2xl font-bold tracking-tight text-text-primary">Exceções e Logs de Erro</h1>
          <p className="mt-1 text-sm text-text-muted">
            Erros iguais viram uma linha só. Expanda para ver os SKUs, reprocesse em lote ou corrija na origem.
          </p>
        </div>
        <div className="flex items-center gap-2 self-start lg:self-auto">
          {canSyncErp && (
            <button
              type="button"
              onClick={() => setAiConfirmOpen(true)}
              disabled={aiBusy}
              className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-700 px-3 py-2 text-xs font-semibold text-white disabled:opacity-50"
            >
              <Sparkles className={`h-3.5 w-3.5 ${aiBusy ? 'animate-pulse' : ''}`} />
              Enriquecer com IA (Lote 5000)
            </button>
          )}
          <button
            type="button"
            onClick={() => void load()}
            className="inline-flex items-center gap-1.5 rounded-lg border border-border-color bg-bg-surface px-3 py-2 text-xs font-semibold text-text-primary"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? 'animate-spin' : ''}`} />
            Atualizar
          </button>
        </div>
      </header>

      {aiQueue && (aiQueue.waiting > 0 || aiQueue.active > 0) && (
        <div className="mt-4 rounded-xl border border-indigo-500/40 bg-indigo-500/10 px-4 py-3" role="status">
          <div className="flex items-center justify-between text-sm">
            <span className="font-semibold text-text-primary">
              IA processando: {(aiQueue.active + aiQueue.waiting).toLocaleString('pt-BR')} na fila
            </span>
            <span className="text-xs text-text-muted">
              {aiQueue.active.toLocaleString('pt-BR')} em andamento · {aiQueue.waiting.toLocaleString('pt-BR')} aguardando
              {aiQueue.failed > 0 && ` · ${aiQueue.failed.toLocaleString('pt-BR')} com falha`}
            </span>
          </div>
          <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-bg-base dark:bg-white/[0.07]">
            <div className="h-full animate-pulse rounded-full bg-indigo-600 dark:bg-[#9d8fff]" style={{ width: '100%' }} />
          </div>
        </div>
      )}

      {importFilter && (
        <p className="mt-4 rounded-lg border border-border-color bg-bg-surface px-3 py-2 text-sm text-text-muted">
          Filtro da importação{importFilter.file ? ` ${importFilter.file}` : ''}
          {importFilter.sku ? `: SKU ${importFilter.sku}` : ''}. Os grupos abaixo reúnem o mesmo tipo de falha. Abra o grupo e procure esse SKU.
        </p>
      )}
      {queues && (queues.stuckPublishes?.length ?? 0) > 0 && (
        <p className="mt-4 rounded-xl border border-amber-500/40 bg-amber-500/10 px-4 py-3 text-sm text-text-primary" role="alert">
          <span className="font-semibold">{stuckPublishMessage(queues.stuckPublishes.length)}</span>
          <span className="mt-1 block text-text-muted">
            {queues.stuckPublishes.map((job) => job.sku || job.id).join(', ')}
          </span>
        </p>
      )}
      {queues?.syncAlert && (
        <p className="mt-4 rounded-xl border border-rose-500/40 bg-rose-500/10 px-4 py-3 text-sm text-text-primary" role="alert">
          <span className="font-semibold">{queues.syncAlert.message}</span>
          {queues.syncAlert.error ? <span className="mt-1 block text-text-muted">{queues.syncAlert.error}</span> : null}
        </p>
      )}
      {queues && queues.queues.length > 0 && (
        <section className="mt-4 overflow-hidden rounded-xl border border-border-color bg-bg-surface" aria-label="Filas">
          <table className="w-full text-left text-sm">
            <caption className="px-4 py-3 text-left text-xs font-semibold uppercase tracking-wide text-text-muted">Filas</caption>
            <thead>
              <tr className="border-t border-border-color text-[11px] uppercase tracking-wide text-text-muted">
                <th className="px-4 py-2 font-semibold">Fila</th>
                <th className="px-4 py-2 font-semibold">Aguardando</th>
                <th className="px-4 py-2 font-semibold">Ativos</th>
                <th className="px-4 py-2 font-semibold">Falhos</th>
                <th className="px-4 py-2 font-semibold">Latência</th>
              </tr>
            </thead>
            <tbody>
              {queues.queues.map((item) => (
                <tr key={item.queue} className="border-t border-border-color text-text-primary">
                  <th className="px-4 py-2 text-left text-sm font-medium">{item.label}</th>
                  <td className="px-4 py-2">{item.available ? item.waiting.toLocaleString('pt-BR') : '—'}</td>
                  <td className="px-4 py-2">{item.available ? item.active.toLocaleString('pt-BR') : '—'}</td>
                  <td className="px-4 py-2">{item.available ? item.failed.toLocaleString('pt-BR') : '—'}</td>
                  <td className="px-4 py-2">{item.available ? latencyLabel(item.latencyMs) : 'sem leitura'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}
      {deadLetterGroups.length > 0 && (
        <section className="mt-4 space-y-2" aria-label="Fila morta">
          {deadLetterGroups.map((group) => (
            <article key={`${group.queue}|${group.error}`} className="flex flex-col gap-3 rounded-xl border border-rose-500/40 bg-rose-500/10 px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
              <div className="min-w-0">
                <p className="text-sm font-semibold text-text-primary">Fila: {group.label}</p>
                <p className="mt-1 truncate text-sm text-text-muted" title={group.error}>Erro: {group.error}</p>
                <p className="mt-1 text-[11px] font-semibold text-text-muted">
                  {group.count.toLocaleString('pt-BR')} {group.count === 1 ? 'ocorrência' : 'ocorrências'}
                  {' · '}{group.attempts.toLocaleString('pt-BR')} tentativas
                </p>
              </div>
              {canWrite && (
                <div className="flex shrink-0 gap-2">
                  <button
                    type="button"
                    onClick={() => void dismissQueue(group.queue)}
                    disabled={queueAction === group.queue}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-border-color bg-bg-surface px-3 py-1.5 text-xs font-semibold text-text-primary disabled:opacity-50"
                  >
                    Limpar Erros Desta Fila
                  </button>
                  <button
                    type="button"
                    onClick={() => void replayQueue(group.queue)}
                    disabled={queueAction === group.queue}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-rose-600 px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-50"
                  >
                    <RotateCw className={`h-3.5 w-3.5 ${queueAction === group.queue ? 'animate-spin' : ''}`} />
                    Reprocessar Todos
                  </button>
                </div>
              )}
            </article>
          ))}
        </section>
      )}
      {error && <p className="mt-4 text-sm text-rose-700 dark:text-rose-200" role="alert">{error}</p>}
      {notice && <p className="mt-4 text-sm text-text-muted" role="status">{notice}</p>}

      <div className="mt-6">
        <section className="min-w-0 space-y-3">
          {systemic && (
            <div
              role="alert"
              className="flex flex-col gap-3 rounded-xl border border-rose-500/40 bg-rose-500/10 px-4 py-3 text-sm text-rose-900 dark:text-rose-100 sm:flex-row sm:items-center sm:justify-between"
            >
              <p className="flex items-start gap-2">
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
                <span>{systemicMessage(systemic)}</span>
              </p>
              {systemic.action === 'reprocess' && canWrite && (
                <button
                  type="button"
                  onClick={() => void reprocess({ groupKeys: [systemic.key] })}
                  disabled={systemic.key === ERP_SYNC_GROUP && !canSyncErp}
                  title={systemic.key === ERP_SYNC_GROUP && !canSyncErp ? 'Apenas administradores podem forçar a leitura do Bling.' : undefined}
                  className="inline-flex shrink-0 items-center gap-1.5 rounded-lg bg-rose-600 px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-50"
                >
                  <RotateCw className="h-3.5 w-3.5" />
                  Reprocessar Todos
                </button>
              )}
            </div>
          )}

          {filter === 'duplicidades' && (
            <div className="space-y-2">
              {!loading && duplicates.length === 0 && (
                <p className="rounded-xl border border-border-color bg-bg-surface px-4 py-8 text-center text-sm text-text-muted">
                  Nenhuma duplicidade aberta.
                </p>
              )}
              {duplicates.map((item) => (
                <article key={item.id} className="flex flex-col gap-3 rounded-xl border border-border-color bg-bg-surface px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
                  <div>
                    <p className="text-sm font-semibold text-text-primary">{item.name}</p>
                    <p className="text-xs text-text-muted">{item.sku}</p>
                    <p className="mt-1 text-sm text-text-primary">{item.label}</p>
                  </div>
                  {canWrite && (
                    <button
                      type="button"
                      onClick={() => void resolveDuplicate(item)}
                      className="rounded-lg bg-amber-600 px-3 py-1.5 text-xs font-semibold text-white"
                    >
                      Resolver
                    </button>
                  )}
                </article>
              ))}
            </div>
          )}

          {filter === 'divergencias' && (
            <div className="space-y-2">
              {!loading && divergences.length === 0 && (
                <p className="rounded-xl border border-border-color bg-bg-surface px-4 py-8 text-center text-sm text-text-muted">
                  Nenhuma divergência aberta. Preço e estoque do ERP não foram alterados.
                </p>
              )}
              {divergences.map((item) => (
                <article key={item.id} className="flex flex-col gap-3 rounded-xl border border-border-color bg-bg-surface px-4 py-3 sm:flex-row sm:items-center sm:justify-between">
                  <div className="flex items-start gap-3">
                    <BrandLogo id={item.marketplace} name={item.marketplace} size={32} />
                    <div>
                      <p className="text-sm font-semibold text-text-primary">{item.name}</p>
                      <p className="text-xs text-text-muted">{item.sku}</p>
                      <p className="mt-1 text-sm text-text-primary">{item.message}</p>
                    </div>
                  </div>
                  <Link href={`/catalogo/${item.erpId}`} className="rounded-lg border border-border-color px-3 py-1.5 text-xs font-semibold text-text-primary">
                    Ir para o Produto
                  </Link>
                </article>
              ))}
            </div>
          )}

          {filter === 'aprovacao-ia' && (
            <AiApprovalPanel
              canWrite={canSyncErp}
              onChanged={setAiPending}
              onNotice={setNotice}
            />
          )}

          {filter === 'saneamento' && (
            <SaneamentoPanel isAdmin={canSyncErp} onNotice={setNotice} />
          )}

          {filter === 'quebrados' && (
            <BrokenFormatPanel isAdmin={canSyncErp} onNotice={setNotice} />
          )}

          {filter !== 'duplicidades' && filter !== 'divergencias' && filter !== 'aprovacao-ia' && filter !== 'saneamento' && filter !== 'quebrados' && !loading && visible.length === 0 && !error && (
            <p className="rounded-xl border border-border-color bg-bg-surface px-4 py-8 text-center text-sm text-text-muted">
              Nenhuma exceção neste filtro.
            </p>
          )}

          {filter !== 'duplicidades' && filter !== 'divergencias' && filter !== 'aprovacao-ia' && filter !== 'saneamento' && filter !== 'quebrados' && visible.length > 0 && (
            <ProblemDataGrid
              groups={visible}
              selection={{ groupKeys: selectedGroups, itemIds: selectedItems }}
              canWrite={canWrite}
              canSyncErp={canSyncErp}
              onToggleGroup={toggleGroup}
              onToggleItem={toggleItem}
              onToggleAll={toggleAll}
              onReprocess={(target) => void reprocess(target)}
              onOpenLog={(itemId) => setDrawer({ itemId, group: null })}
              onOpenGroup={(group) => setDrawer({ itemId: null, group })}
            />
          )}
        </section>
      </div>

      {batch && (
        <div className="fixed bottom-24 right-5 z-40 w-80 rounded-xl border border-border-color bg-bg-surface p-3 text-xs text-text-primary shadow-xl" role="status">
          <div className="flex items-center justify-between">
            <p className="font-semibold">
              {batchDone ? 'Reprocessamento concluído' : `Reprocessando ${batch.processed.toLocaleString('pt-BR')}/${batch.total.toLocaleString('pt-BR')}...`}
            </p>
            {batchDone && (
              <button type="button" className="text-text-muted underline" onClick={() => setBatch(null)}>Fechar</button>
            )}
          </div>
          <div className="mt-2 h-2 overflow-hidden rounded-full bg-bg-base">
            <div
              className="ui-progress h-full w-full bg-emerald-600"
              style={{ transform: `scaleX(${batch.total ? Math.min(1, batch.processed / batch.total) : 0})` }}
            />
          </div>
          {batchDone && (
            <p className="mt-2">
              {batch.rows_error.toLocaleString('pt-BR')} falha(s).{' '}
              {batch.rows_error > 0 && (
                <a className="font-semibold underline" href={`${API_BASE_URL}/api/catalog/batch-jobs/${batch.id}/errors.csv`}>
                  Baixar log de falhas (CSV)
                </a>
              )}
            </p>
          )}
        </div>
      )}

      {selectedTotal > 0 && (
        <div className="fixed bottom-6 left-1/2 z-40 flex -translate-x-1/2 flex-wrap items-center gap-2 rounded-full border border-border-color bg-bg-base px-4 py-2 text-xs text-text-primary shadow-2xl">
          <span className="font-semibold tabular-nums">
            {selectedTotal.toLocaleString('pt-BR')} {selectedTotal === 1 ? 'item selecionado' : 'itens selecionados'}
          </span>
          {canWrite && (
            <>
              <button
                type="button"
                className="inline-flex items-center gap-1 rounded-full bg-emerald-700 px-3 py-1 font-semibold text-white"
                onClick={() => {
                  void reprocess(selection());
                  clearSelection();
                }}
              >
                <RotateCw className="h-3 w-3" />
                Reprocessar Selecionados
              </button>
              <button
                type="button"
                className="inline-flex items-center gap-1 rounded-full border border-border-color px-3 py-1 font-semibold"
                onClick={() => void dismiss()}
              >
                <Archive className="h-3 w-3" />
                Ignorar/Arquivar Erro
              </button>
            </>
          )}
          <button
            type="button"
            className="inline-flex items-center gap-1 rounded-full border border-border-color px-3 py-1 font-semibold"
            onClick={() => void exportCsv()}
          >
            <Download className="h-3 w-3" />
            Exportar Lista de Erros (CSV)
          </button>
          <button type="button" className="text-text-muted underline" onClick={clearSelection}>
            Limpar
          </button>
        </div>
      )}

      {drawer && <ProblemLogDrawer itemId={drawer.itemId} group={drawer.group} onClose={() => setDrawer(null)} />}
      {aiConfirmOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" role="dialog" aria-modal="true" aria-labelledby="ai-batch-modal-title">
          <div className="w-full max-w-md rounded-2xl border border-border-color bg-bg-surface p-6 shadow-xl">
            <h2 id="ai-batch-modal-title" className="text-lg font-bold text-text-primary">
              Iniciar Enriquecimento em Massa
            </h2>
            <ul className="mt-4 space-y-2 text-sm text-text-muted">
              <li>
                <span className="font-semibold text-text-primary">Até 5.000 produtos</span> serão processados
                (NCM, descrição, SEO, nome padronizado e atributos).
              </li>
              <li>
                Custo estimado: <span className="font-semibold text-text-primary">~US$ 1,50</span>
                {' '}(5.000 × ~4 chamadas × US$ 0,00007).
              </li>
              <li>
                Tempo estimado: <span className="font-semibold text-text-primary">~2 a 4 horas</span>
                {' '}(worker a 5 jobs/s; depende do throughput do Gemini).
              </li>
              <li>Nada é gravado no Bling automaticamente — cada sugestão exige aprovação humana.</li>
            </ul>
            <div className="mt-6 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setAiConfirmOpen(false)}
                className="rounded-lg border border-border-color px-4 py-2 text-xs font-semibold text-text-primary"
              >
                Cancelar
              </button>
              <button
                type="button"
                onClick={() => void startAiBatch()}
                disabled={aiBusy}
                className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-700 px-4 py-2 text-xs font-semibold text-white disabled:opacity-50"
              >
                <Sparkles className="h-3.5 w-3.5" />
                Confirmar e Iniciar
              </button>
            </div>
          </div>
        </div>
      )}
    </main>
  );
}
