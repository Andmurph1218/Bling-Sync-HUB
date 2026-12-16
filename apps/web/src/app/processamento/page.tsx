'use client';

import { useCallback, useEffect, useState } from 'react';
import { ChevronDown, Play, RefreshCw, RotateCw, Trash2 } from 'lucide-react';
import { apiFetch } from '../../utils/api-client';
import { useCurrentRole } from '../../components/app-shell';
import { MountedOverlay } from '../../components/ui/overlay';
import { Button } from '../../components/ui/button';

interface OpsQueueJob {
  id?: string;
  name: string;
  state: string;
  failedReason: string | null;
  processedOn: number | null;
  finishedOn: number | null;
}

interface OpsQueue {
  queue: string;
  label: string;
  waiting: number;
  active: number;
  delayed: number;
  failed: number;
  completed: number;
  latencyMs: number | null;
  available: boolean;
  jobs: OpsQueueJob[];
}

interface OpsBatch {
  id: string;
  kind: 'ai_approval' | 'broken_format' | 'pilot';
  label: string;
  status: string;
  total: number;
  processed: number;
  succeeded: number;
  failed: number;
  createdAt: string;
  finishedAt: string | null;
}

interface OpsCron {
  id: string;
  label: string;
  enabled: boolean;
  schedule: string;
  nextRunAt: string | null;
  disabledReason: string | null;
  candidates?: number;
}

interface OpsBackground {
  queues: OpsQueue[];
  runningBatches: OpsBatch[];
  recentBatches: OpsBatch[];
  crons: OpsCron[];
  sync: {
    status: string;
    total: number;
    processed: number;
    page: number;
    lastCompletedPage: number;
    errorMessage: string | null;
    updatedAt: string | null;
  } | null;
  failedTotal: number;
  aiBatchSize: number;
  aiEnrich: {
    batchSize: number;
    priceInputUsdPerMTok: number;
    priceOutputUsdPerMTok: number;
    usdBrl: number;
    dailyCallLimit: number;
    dailyTokenLimit: number;
    batchApiMin: number;
    candidates: number;
  };
}

interface AiUsage {
  calls: number;
  tokens: number;
  costBrl: number;
  limits: { calls: number; tokens: number };
  pctCalls: number;
  pctTokens: number;
  capReached: boolean;
  resumeAt: string | null;
}

const JOB_STATE_LABEL: Record<string, string> = {
  waiting: 'aguardando',
  active: 'ativo',
  delayed: 'adiado',
  failed: 'falhou',
  completed: 'concluído',
  unknown: '—',
};

const BATCH_STATUS_LABEL: Record<string, string> = {
  running: 'em andamento',
  active: 'ativo',
  done: 'concluído',
  failed: 'falhou',
};

function when(ms: number | string | null): string {
  if (ms == null) return '—';
  const date = typeof ms === 'string' ? new Date(ms) : new Date(ms);
  return date.toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
}

function latencyLabel(ms: number | null): string {
  if (ms === null) return '—';
  return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`;
}

function eta(batch: OpsBatch): string {
  if (batch.processed <= 0 || batch.total <= batch.processed) return '—';
  // ~3 req/s no limitador global do Bling.
  const remainingSec = Math.ceil((batch.total - batch.processed) / 2.5);
  return remainingSec < 90 ? `~${remainingSec} s` : `~${Math.ceil(remainingSec / 60)} min`;
}

const SYNC_STATUS_LABEL: Record<string, string> = {
  idle: 'parado',
  processing: 'sincronizando',
  completed: 'concluído',
  failed: 'falhou',
};

export default function ProcessamentoPage() {
  const { hasRole } = useCurrentRole();
  const canWrite = hasRole('operator', 'admin');
  const [data, setData] = useState<OpsBackground | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [confirmCron, setConfirmCron] = useState<OpsCron | null>(null);
  const [aiUsage, setAiUsage] = useState<AiUsage | null>(null);

  const load = useCallback(async () => {
    try {
      setData(await apiFetch<OpsBackground>('/api/ops/background'));
      setError(null);
    } catch {
      setError('Não foi possível ler o processamento em background.');
    }
  }, []);

  useEffect(() => {
    void load();
    const timer = setInterval(() => void load(), 10_000);
    return () => clearInterval(timer);
  }, [load]);

  async function queueAction(name: string, action: 'retry-failed' | 'clean-completed') {
    setBusy(`${name}:${action}`);
    try {
      const result = await apiFetch<{ retried?: number; cleaned?: number }>(
        `/api/ops/queues/${encodeURIComponent(name)}/${action}`,
        { method: 'POST' }
      );
      setNotice(result.retried !== undefined ? `${result.retried} jobs reenfileirados.` : `${result.cleaned} jobs concluídos removidos.`);
      void load();
    } catch {
      setNotice('Ação não concluída — verifique a fila.');
    } finally {
      setBusy(null);
    }
  }

  function askRunNow(cron: OpsCron) {
    setAiUsage(null);
    setConfirmCron(cron);
    if (cron.id === 'auto-enrich' || cron.id === 'enrich-useful') {
      apiFetch<AiUsage>('/api/admin/ai/usage').then(setAiUsage).catch(() => setAiUsage(null));
    }
  }

  async function runNow(cronId: string, force = false) {
    const endpoint =
      cronId === 'auto-enrich'
        ? '/api/admin/ai/enrich-batch-catalog'
        : cronId === 'enrich-useful'
          ? '/api/admin/ai/enrich-useful-batch'
          : cronId === 'dedup'
            ? '/api/admin/duplicates/scan'
            : '/api/admin/reconcile-now';
    setBusy(`cron:${cronId}`);
    try {
      await apiFetch(force ? `${endpoint}?force=true` : endpoint, { method: 'POST' });
      setNotice(force ? 'Execução manual forçada disparada (acima do hard cap).' : 'Execução manual disparada.');
      void load();
    } catch {
      setNotice('Não foi possível disparar.');
    } finally {
      setBusy(null);
    }
  }

  async function syncNow() {
    setBusy('sync');
    try {
      await apiFetch('/api/admin/sync-full', { method: 'POST' });
      setNotice('Sync do ERP enfileirado.');
      void load();
    } catch {
      setNotice('Não foi possível disparar o sync.');
    } finally {
      setBusy(null);
    }
  }

  const sync = data?.sync ?? null;
  const syncRunning = sync?.status === 'processing';

  return (
    <main className="mx-auto max-w-6xl px-6 py-8">
      <h1 className="text-xl font-bold text-text-primary">Processamento em Background</h1>
      <p className="mt-1 text-xs text-text-muted">
        Tudo o que roda em background no HUB: filas BullMQ, lotes em andamento, rotinas agendadas e o sync completo do ERP.
      </p>
      {error && <p className="mt-4 text-sm text-rose-700 dark:text-rose-200" role="alert">{error}</p>}
      {notice && <p className="mt-4 text-sm text-text-muted" role="status">{notice}</p>}

      {/* Seção 1 — Filas BullMQ */}
      <section className="mt-6 overflow-hidden rounded-xl border border-border-color bg-bg-surface" aria-label="Filas BullMQ">
        <h2 className="px-4 py-3 text-xs font-semibold uppercase tracking-wide text-text-muted">Filas BullMQ</h2>
        <table className="w-full text-left text-sm">
          <thead>
            <tr className="border-t border-border-color text-[11px] uppercase tracking-wide text-text-muted">
              <th className="px-4 py-2 font-semibold">Fila</th>
              <th className="px-4 py-2 font-semibold">Aguardando</th>
              <th className="px-4 py-2 font-semibold">Ativos</th>
              <th className="px-4 py-2 font-semibold">Adiados</th>
              <th className="px-4 py-2 font-semibold">Falhos</th>
              <th className="px-4 py-2 font-semibold">Concluídos</th>
              <th className="px-4 py-2 font-semibold">Latência</th>
              <th className="px-4 py-2 font-semibold"><span className="sr-only">Ações</span></th>
            </tr>
          </thead>
          <tbody>
            {(data?.queues ?? []).map((queue) => (
              <QueueRows
                key={queue.queue}
                queue={queue}
                canWrite={canWrite}
                busy={busy}
                expanded={expanded === queue.queue}
                onToggle={() => setExpanded(expanded === queue.queue ? null : queue.queue)}
                onAction={queueAction}
              />
            ))}
          </tbody>
        </table>
      </section>

      {/* Seção 2 — Batches em andamento e recentes */}
      <section className="mt-6 rounded-xl border border-border-color bg-bg-surface p-4" aria-label="Lotes em andamento">
        <h2 className="text-xs font-semibold uppercase tracking-wide text-text-muted">Lotes em andamento</h2>
        {(data?.runningBatches.length ?? 0) === 0 && (
          <p className="mt-2 text-sm text-text-muted">Nenhum lote em andamento.</p>
        )}
        <div className="mt-3 space-y-2">
          {data?.runningBatches.map((batch) => (
            <div key={batch.id} className="rounded-lg border border-border-color bg-bg-base/60 p-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-sm font-semibold text-text-primary">{batch.label}</p>
                <span className="text-[11px] text-text-muted">
                  {batch.processed.toLocaleString('pt-BR')}/{batch.total.toLocaleString('pt-BR')} · restam {eta(batch)}
                </span>
              </div>
              <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-border-color/40">
                <div
                  className="h-full rounded-full bg-emerald-600 transition-all"
                  style={{ width: `${batch.total > 0 ? Math.min(100, (batch.processed / batch.total) * 100) : 0}%` }}
                />
              </div>
              {batch.failed > 0 && (
                <p className="mt-1 text-[11px] font-semibold text-rose-700 dark:text-rose-300">
                  {batch.failed.toLocaleString('pt-BR')} itens com falha
                </p>
              )}
            </div>
          ))}
        </div>

        <h3 className="mt-5 text-xs font-semibold uppercase tracking-wide text-text-muted">Lotes concluídos (últimos 30 dias)</h3>
        {(data?.recentBatches.length ?? 0) === 0 && (
          <p className="mt-2 text-sm text-text-muted">Nenhum lote nos últimos 30 dias.</p>
        )}
        <ul className="mt-2 space-y-1.5">
          {data?.recentBatches.map((batch) => (
            <li key={batch.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border-color bg-bg-base/60 px-3 py-2 text-xs">
              <span className="font-medium text-text-primary">{batch.label}</span>
              <span className="text-text-muted">
                {BATCH_STATUS_LABEL[batch.status] ?? batch.status} · {batch.processed.toLocaleString('pt-BR')} processados
                {batch.succeeded > 0 ? ` · ${batch.succeeded.toLocaleString('pt-BR')} ok` : ''}
                {batch.failed > 0 ? ` · ${batch.failed.toLocaleString('pt-BR')} falhos` : ''}
                {' · '}{when(batch.createdAt)}{batch.finishedAt ? ` → ${when(batch.finishedAt)}` : ''}
              </span>
            </li>
          ))}
        </ul>
      </section>

      {/* Seção 3 — Cron jobs */}
      <section className="mt-6 rounded-xl border border-border-color bg-bg-surface p-4" aria-label="Rotinas agendadas">
        <h2 className="text-xs font-semibold uppercase tracking-wide text-text-muted">Rotinas agendadas</h2>
        <ul className="mt-3 space-y-2">
          {data?.crons.map((cron) => {
            const enrichPaused = (cron.id === 'auto-enrich' || cron.id === 'enrich-useful') && data.aiBatchSize === 0;
            return (
              <li key={cron.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-border-color bg-bg-base/60 px-3 py-2">
                <div>
                  <p className="text-sm font-medium text-text-primary">{cron.label}</p>
                  <p className="text-[11px] text-text-muted">
                    {cron.id === 'enrich-useful'
                      ? `Enriquece produtos classificados como frágeis úteis (sem NCM, descrição, SEO ou nome padronizado)${cron.candidates ? '' : ' — Nenhum produto útil pendente'}`
                      : cron.enabled && !enrichPaused
                        ? `Agendado: ${cron.schedule}${cron.nextRunAt ? ` · próximo: ${when(cron.nextRunAt)}` : ''}`
                        : (cron.disabledReason ?? 'Desligado (config)')}
                    {cron.candidates != null && cron.candidates > 0 && ` · ${cron.candidates.toLocaleString('pt-BR')} produtos úteis elegíveis`}
                    {enrichPaused && ' · Enriquecimento pausado (AI_BATCH_SIZE=0)'}
                  </p>
                </div>
                {canWrite && cron.enabled && !enrichPaused && (
                  <button
                    type="button"
                    onClick={() => askRunNow(cron)}
                    disabled={busy === `cron:${cron.id}`}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-border-color bg-bg-surface px-3 py-1.5 text-xs font-semibold text-text-primary hover:bg-bg-base disabled:opacity-50"
                  >
                    <Play className="h-3 w-3" aria-hidden />
                    Rodar agora
                  </button>
                )}
                {canWrite && enrichPaused && (
                  <button
                    type="button"
                    disabled
                    className="inline-flex items-center gap-1.5 rounded-lg border border-border-color bg-bg-surface px-3 py-1.5 text-xs font-semibold text-text-muted opacity-60"
                  >
                    Enriquecimento pausado (AI_BATCH_SIZE=0)
                  </button>
                )}
              </li>
            );
          })}
        </ul>
      </section>

      {/* Seção 4 — Sync completo do ERP */}
      <section className="mt-6 rounded-xl border border-border-color bg-bg-surface p-4" aria-label="Sync completo do ERP">
        <h2 className="text-xs font-semibold uppercase tracking-wide text-text-muted">Sync completo do ERP</h2>
        {sync ? (
          <div className="mt-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-sm text-text-primary">
                Status: <strong>{SYNC_STATUS_LABEL[sync.status] ?? sync.status}</strong>
                {syncRunning && ` · página ${sync.page} · ${sync.lastCompletedPage} concluídas`}
                {sync.updatedAt ? ` · atualizado ${when(sync.updatedAt)}` : ''}
              </p>
              {canWrite && (
                <button
                  type="button"
                  onClick={() => void syncNow()}
                  disabled={busy === 'sync'}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-border-color bg-bg-surface px-3 py-1.5 text-xs font-semibold text-text-primary hover:bg-bg-base disabled:opacity-50"
                >
                  <RefreshCw className={`h-3 w-3 ${busy === 'sync' ? 'animate-spin' : ''}`} aria-hidden />
                  {sync.status === 'failed' && sync.lastCompletedPage > 0 ? 'Retomar sync' : 'Sincronizar agora'}
                </button>
              )}
            </div>
            {syncRunning && sync.total > 0 && (
              <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-border-color/40">
                <div className="h-full rounded-full bg-emerald-600 transition-all" style={{ width: `${Math.min(100, (sync.processed / sync.total) * 100)}%` }} />
              </div>
            )}
            {sync.errorMessage && <p className="mt-1 text-[11px] text-rose-700 dark:text-rose-300">{sync.errorMessage}</p>}
          </div>
        ) : (
          <p className="mt-2 text-sm text-text-muted">Sem leitura do sync.</p>
        )}
      </section>
      {confirmCron && (
        <MountedOverlay label={`Confirmar ${confirmCron.label}`} onDismiss={() => setConfirmCron(null)} className="max-w-md p-6">
          {(close) => (
            <CronRunConfirm
              cron={confirmCron}
              aiEnrich={data?.aiEnrich ?? null}
              aiUsage={aiUsage}
              busy={busy === `cron:${confirmCron.id}`}
              onCancel={close}
              onConfirm={() => { close(); void runNow(confirmCron.id); }}
              onForce={() => { close(); void runNow(confirmCron.id, true); }}
            />
          )}
        </MountedOverlay>
      )}
    </main>
  );
}

function CronRunConfirm({
  cron,
  aiEnrich,
  aiUsage,
  busy,
  onCancel,
  onConfirm,
  onForce,
}: {
  cron: OpsCron;
  aiEnrich: OpsBackground['aiEnrich'] | null;
  aiUsage: AiUsage | null;
  busy: boolean;
  onCancel: () => void;
  onConfirm: () => void;
  onForce: () => void;
}) {
  const isEnrich = cron.id === 'auto-enrich' || cron.id === 'enrich-useful';
  const candidates = cron.id === 'enrich-useful' ? (cron.candidates ?? 0) : (aiEnrich?.candidates ?? 0);
  const [forceConfirm, setForceConfirm] = useState(false);
  if (isEnrich && aiEnrich && candidates === 0) {
    return (
      <div>
        <h2 className="text-base font-semibold text-text-primary">Rodar agora: {cron.label}</h2>
        <p className="mt-2 text-sm text-text-muted" role="status">
          Nenhum produto pendente para enriquecimento. Todos os produtos ativos já passaram pelo enriquecimento de IA.
        </p>
        <div className="mt-6 flex justify-end gap-2">
          <Button variant="primary" onClick={onCancel}>OK</Button>
        </div>
      </div>
    );
  }
  if (!isEnrich || !aiEnrich) {
    return (
      <div>
        <h2 className="text-base font-semibold text-text-primary">Rodar agora: {cron.label}</h2>
        <p className="mt-2 text-sm text-text-muted">Isso vai executar a rotina manualmente, fora do agendamento. Confirmar?</p>
        <div className="mt-6 flex justify-end gap-2">
          <Button onClick={onCancel}>Cancelar</Button>
          <Button variant="primary" onClick={onConfirm} disabled={busy}>Confirmar e Disparar</Button>
        </div>
      </div>
    );
  }

  const { priceInputUsdPerMTok, priceOutputUsdPerMTok, usdBrl, dailyTokenLimit, batchApiMin } = aiEnrich;
  const batchSize = cron.id === 'enrich-useful'
    ? Math.min(cron.candidates ?? 0, aiEnrich.batchSize)
    : aiEnrich.batchSize;
  const brl = (usd: number) => usd * usdBrl;
  const fmtBrl = (v: number) => v.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
  // Batch API cobra 50%: light ~200 in + ~250 out; heavy ~500 in + ~600 out por produto.
  const costMinUsd = (batchSize * (200 * priceInputUsdPerMTok + 250 * priceOutputUsdPerMTok) / 1_000_000) * 0.5;
  const costMaxUsd = (batchSize * (500 * priceInputUsdPerMTok + 600 * priceOutputUsdPerMTok) / 1_000_000) * 0.5;
  const minutes = Math.ceil(batchSize / 5 / 60) + 3;
  const timeLabel = minutes < 60 ? `~${minutes} min` : `~${(minutes / 60).toFixed(1)} h`;
  const viaBatchApi = batchSize >= batchApiMin;
  const tokensMin = batchSize * 450;
  const pctTokens = dailyTokenLimit > 0 ? Math.round((tokensMin / dailyTokenLimit) * 100) : 0;
  const tokensWarning = pctTokens >= 80;
  const callsLeft = aiUsage ? Math.max(0, aiUsage.limits.calls - aiUsage.calls) : null;
  const exceedsCalls = callsLeft !== null && batchSize > callsLeft;
  const exceeds = exceedsCalls || (aiUsage?.capReached ?? false);
  const resetLabel = aiUsage?.resumeAt
    ? new Date(aiUsage.resumeAt).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' })
    : null;

  return (
    <div>
      <h2 className="text-base font-semibold text-text-primary">Rodar agora: {cron.label}</h2>
      <p className="mt-2 text-sm text-text-muted">
        {cron.id === 'enrich-useful'
          ? 'Enriquece produtos classificados como frágeis úteis (sem NCM, descrição, SEO ou nome padronizado). Nada vai ao Bling sem aprovação humana.'
          : 'Gera sugestões de NCM, descrição, SEO, nome e atributos. Nada vai ao Bling sem aprovação humana.'}
      </p>
      <dl className="mt-4 grid grid-cols-2 gap-3 text-sm">
        <div className="rounded-lg border border-border-color/60 px-3 py-2 dark:border-white/[0.08]">
          <dt className="text-xs text-text-muted">Lote</dt>
          <dd className="font-semibold tabular-nums text-text-primary">até {batchSize.toLocaleString('pt-BR')} produtos</dd>
        </div>
        <div className="rounded-lg border border-border-color/60 px-3 py-2 dark:border-white/[0.08]">
          <dt className="text-xs text-text-muted">Tempo estimado</dt>
          <dd className="font-semibold text-text-primary">{timeLabel}{viaBatchApi ? ' (Batch API)' : ''}</dd>
        </div>
        <div className="col-span-2 rounded-lg border border-border-color/60 px-3 py-2 dark:border-white/[0.08]">
          <dt className="text-xs text-text-muted">Custo estimado</dt>
          <dd className="font-semibold tabular-nums text-text-primary">
            {fmtBrl(brl(costMinUsd))} – {fmtBrl(brl(costMaxUsd))}
          </dd>
          <dd className="mt-0.5 text-[11px] text-text-muted">varia conforme o que falta em cada produto</dd>
        </div>
      </dl>
      {tokensWarning && (
        <p className="mt-3 rounded-lg border border-amber-600/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-200" role="alert">
          O lote vai consumir ~{pctTokens}% do limite diário de tokens.
        </p>
      )}
      {exceeds && (
        <div className="mt-3 rounded-lg border border-amber-600/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-200" role="alert">
          <p className="font-semibold">
            Hard cap atingido hoje: {aiUsage ? `${aiUsage.calls.toLocaleString('pt-BR')} calls / ${aiUsage.tokens.toLocaleString('pt-BR')} tokens / ${fmtBrl(aiUsage.costBrl)}` : '—'}
            {aiUsage && ` (${aiUsage.pctCalls}% calls · ${aiUsage.pctTokens}% tokens do limite diário)`}.
            {' '}O próximo lote automático roda {resetLabel ? `às ${resetLabel}` : 'após o reset'} (reset do hard cap à meia-noite do Pacífico).
          </p>
          <p className="mt-1">O lote excede o limite diário restante — o disparo normal não será feito.</p>
          {forceConfirm && (
            <p className="mt-2 font-semibold">
              Isso vai exceder o hard cap diário. Custo adicional estimado: {fmtBrl(brl(costMinUsd))} a {fmtBrl(brl(costMaxUsd))} para {batchSize.toLocaleString('pt-BR')} produtos. Tem certeza?
            </p>
          )}
        </div>
      )}
      <div className="mt-6 flex flex-wrap justify-end gap-2">
        <Button onClick={onCancel}>Cancelar</Button>
        {exceeds && (
          <Button
            variant="secondary"
            className="border border-amber-600/60 text-amber-800 hover:bg-amber-500/10 dark:text-amber-200"
            onClick={() => (forceConfirm ? onForce() : setForceConfirm(true))}
            disabled={busy}
          >
            {forceConfirm ? 'Tem certeza? Exceder o hard cap' : 'Forçar liberação agora'}
          </Button>
        )}
        {!exceeds && (
          <Button variant="primary" onClick={onConfirm} disabled={busy}>Confirmar e Disparar</Button>
        )}
      </div>
    </div>
  );
}

function QueueRows({
  queue,
  canWrite,
  busy,
  expanded,
  onToggle,
  onAction,
}: {
  queue: OpsQueue;
  canWrite: boolean;
  busy: string | null;
  expanded: boolean;
  onToggle: () => void;
  onAction: (name: string, action: 'retry-failed' | 'clean-completed') => Promise<void>;
}) {
  return (
    <>
      <tr className="border-t border-border-color text-text-primary">
        <th className="px-4 py-2 text-left text-sm font-medium">
          <button type="button" onClick={onToggle} className="inline-flex items-center gap-1.5 font-medium" aria-expanded={expanded}>
            <ChevronDown className={`h-3.5 w-3.5 transition-transform ${expanded ? '' : '-rotate-90'}`} aria-hidden />
            {queue.label}
            <span className="text-[11px] font-normal text-text-muted">{queue.queue}</span>
          </button>
        </th>
        <td className="px-4 py-2">{queue.available ? queue.waiting.toLocaleString('pt-BR') : '—'}</td>
        <td className="px-4 py-2">{queue.available ? queue.active.toLocaleString('pt-BR') : '—'}</td>
        <td className="px-4 py-2">{queue.available ? queue.delayed.toLocaleString('pt-BR') : '—'}</td>
        <td className={`px-4 py-2 ${queue.failed > 0 ? 'font-semibold text-rose-700 dark:text-rose-300' : ''}`}>
          {queue.available ? queue.failed.toLocaleString('pt-BR') : '—'}
        </td>
        <td className="px-4 py-2">{queue.available ? queue.completed.toLocaleString('pt-BR') : '—'}</td>
        <td className="px-4 py-2">{queue.available ? latencyLabel(queue.latencyMs) : 'sem leitura'}</td>
        <td className="px-4 py-2">
          {canWrite && queue.available && (
            <div className="flex gap-1.5">
              {queue.failed > 0 && (
                <button
                  type="button"
                  onClick={() => void onAction(queue.queue, 'retry-failed')}
                  disabled={busy === `${queue.queue}:retry-failed`}
                  className="inline-flex items-center gap-1 rounded-md border border-border-color bg-bg-surface px-2 py-1 text-[11px] font-semibold text-text-primary hover:bg-bg-base disabled:opacity-50"
                >
                  <RotateCw className={`h-3 w-3 ${busy === `${queue.queue}:retry-failed` ? 'animate-spin' : ''}`} aria-hidden />
                  Reprocessar falhos
                </button>
              )}
              {queue.completed > 0 && (
                <button
                  type="button"
                  onClick={() => void onAction(queue.queue, 'clean-completed')}
                  disabled={busy === `${queue.queue}:clean-completed`}
                  className="inline-flex items-center gap-1 rounded-md border border-border-color bg-bg-surface px-2 py-1 text-[11px] font-semibold text-text-muted hover:bg-bg-base disabled:opacity-50"
                >
                  <Trash2 className="h-3 w-3" aria-hidden />
                  Limpar concluídos
                </button>
              )}
            </div>
          )}
        </td>
      </tr>
      {expanded && (
        <tr className="border-t border-border-color bg-bg-base/40">
          <td colSpan={8} className="px-4 py-2">
            {queue.jobs.length === 0 ? (
              <p className="text-xs text-text-muted">Sem jobs recentes.</p>
            ) : (
              <ul className="space-y-1 text-xs">
                {queue.jobs.map((job) => (
                  <li key={job.id} className="flex flex-wrap items-center gap-2 text-text-muted">
                    <span className="font-mono">{job.id}</span>
                    <span className="font-medium text-text-primary">{job.name}</span>
                    <span>{JOB_STATE_LABEL[job.state] ?? job.state}</span>
                    {job.failedReason && <span className="text-rose-700 dark:text-rose-300">{job.failedReason}</span>}
                    <span>{job.finishedOn ? `fim ${when(job.finishedOn)}` : job.processedOn ? `início ${when(job.processedOn)}` : ''}</span>
                  </li>
                ))}
              </ul>
            )}
          </td>
        </tr>
      )}
    </>
  );
}
