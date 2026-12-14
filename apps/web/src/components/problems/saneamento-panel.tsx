'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { Archive, Copy, Loader2, ScanSearch, Sparkles, Trash2, X } from 'lucide-react';
import { apiFetch } from '../../utils/api-client';

interface DuplicatePair {
  alert_id: string;
  product_id: string;
  erp_id: string;
  name: string | null;
  erp_sku: string | null;
  conflict_type: string;
  other_product_id: string | null;
  other_erp_id: string | null;
  other_name: string | null;
  other_sku: string | null;
  ai_verdict: 'same_product' | 'different' | null;
  ai_justification: string | null;
}

interface FragileCandidate {
  candidate_id: string;
  product_id: string;
  name: string | null;
  erp_sku: string | null;
  criteria_count: number;
  criteria: string[];
  ai_verdict: 'disposable' | 'useful' | null;
  ai_justification: string | null;
}

interface SaneamentoPayload {
  duplicates: DuplicatePair[];
  fragile: FragileCandidate[];
}

const CRITERIA_LABEL: Record<string, string> = {
  price: 'Preço zerado',
  stock: 'Sem estoque',
  image: 'Sem imagem',
  name: 'Nome frágil/SKU',
};

const VERDICT_LABEL: Record<string, string> = {
  same_product: 'IA: mesmo produto',
  different: 'IA: produtos diferentes',
  disposable: 'IA: descartável',
  useful: 'IA: parece útil',
};

/**
 * Saneamento do catálogo: duplicidades confirmadas pela IA e cadastros frágeis.
 * Arquivar é sempre local (archived_at) — o Bling só é tocado se o admin
 * marcar "Também inativar no Bling" explicitamente.
 */
export function SaneamentoPanel({
  isAdmin,
  onNotice,
}: {
  isAdmin: boolean;
  onNotice: (message: string) => void;
}) {
  const [data, setData] = useState<SaneamentoPayload>({ duplicates: [], fragile: [] });
  const [loading, setLoading] = useState(true);
  const [scanBusy, setScanBusy] = useState<'dedup' | 'fragile' | null>(null);
  const [masters, setMasters] = useState<Map<string, string>>(new Map());
  const [selectedFragile, setSelectedFragile] = useState<Set<string>>(new Set());
  const [selectedPairs, setSelectedPairs] = useState<Set<string>>(new Set());
  const [inactivateErp, setInactivateErp] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [batchBusy, setBatchBusy] = useState(false);
  const [bulkBusy, setBulkBusy] = useState<'dismiss' | 'merge' | 'different' | 'disposable' | 'useful' | 'catalog' | null>(null);
  const [kitBusy, setKitBusy] = useState<'dry' | 'run' | null>(null);
  const [kitReport, setKitReport] = useState<{
    dryRun: boolean; total: number; plannedDelete: number; plannedInactivate: number;
    deleted: number; inactivated: number; errors: number;
    items: Array<{ erpId: string; erpSku: string | null; name: string | null; plannedAction: 'delete' | 'inactivate'; outcome: string; detail?: string }>;
  } | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      setData(await apiFetch<SaneamentoPayload>('/api/admin/ai/saneamento'));
    } catch {
      onNotice('Não foi possível ler o saneamento do catálogo.');
    } finally {
      setLoading(false);
    }
  }, [onNotice]);

  useEffect(() => {
    void load();
  }, [load]);

  const runScan = async (kind: 'dedup' | 'fragile') => {
    setScanBusy(kind);
    try {
      const result = await apiFetch<{ queued: number }>(
        kind === 'dedup' ? '/api/admin/ai/dedup-scan' : '/api/admin/ai/fragile-scan',
        { method: 'POST' }
      );
      onNotice(
        kind === 'dedup'
          ? `${result.queued.toLocaleString('pt-BR')} pares enviados para a IA analisar.`
          : `${result.queued.toLocaleString('pt-BR')} cadastros frágeis enviados para a IA.`
      );
    } catch {
      onNotice('Não foi possível iniciar a varredura.');
    } finally {
      setScanBusy(null);
    }
  };

  const confirmDifferent = async (pair: DuplicatePair) => {
    setBusyId(pair.alert_id);
    try {
      await apiFetch(`/api/duplicates/${pair.alert_id}/resolve`, {
        method: 'POST',
        json: { action: 'dismiss' },
      });
      onNotice('Par confirmado como produtos diferentes. Nada foi arquivado.');
      await load();
    } catch (error) {
      onNotice(error instanceof Error ? error.message : 'Não foi possível confirmar o par.');
    } finally {
      setBusyId(null);
    }
  };

  const mergeArchive = async (pair: DuplicatePair) => {
    const masterId = masters.get(pair.alert_id) ?? pair.product_id;
    const archiveId = masterId === pair.product_id ? pair.other_product_id : pair.product_id;
    if (!archiveId) return;
    const masterName = masterId === pair.product_id ? pair.name : pair.other_name;
    if (!window.confirm(`Manter "${masterName ?? 'mestre'}" e arquivar o duplicado? Ação local — o Bling não muda.`)) return;
    setBusyId(pair.alert_id);
    try {
      await apiFetch(`/api/duplicates/${pair.alert_id}/resolve`, {
        method: 'POST',
        json: { action: 'archive', archiveProductId: archiveId, inactivateInErp: inactivateErp },
      });
      onNotice('Duplicado arquivado. O mestre continua ativo.');
      await load();
    } catch (error) {
      onNotice(error instanceof Error ? error.message : 'Não foi possível arquivar o duplicado.');
    } finally {
      setBusyId(null);
    }
  };

  const archiveSelected = async () => {
    if (selectedFragile.size === 0) return;
    const extra = inactivateErp ? ' e inativa no Bling' : ' (o Bling não muda)';
    if (!window.confirm(`Arquivar ${selectedFragile.size} cadastro(s)${extra}?`)) return;
    setBatchBusy(true);
    try {
      const result = await apiFetch<{ archived: number; erpCalls: number }>(
        '/api/admin/ai/saneamento/archive',
        { method: 'POST', json: { productIds: [...selectedFragile], inactivateInErp: inactivateErp } }
      );
      onNotice(
        `${result.archived.toLocaleString('pt-BR')} cadastro(s) arquivados` +
          (result.erpCalls > 0 ? ` e ${result.erpCalls} inativados no Bling.` : '.')
      );
      setSelectedFragile(new Set());
      await load();
    } catch (error) {
      onNotice(error instanceof Error ? error.message : 'Não foi possível arquivar os selecionados.');
    } finally {
      setBatchBusy(false);
    }
  };

  const toggleFragile = (productId: string) => {
    setSelectedFragile((prev) => {
      const next = new Set(prev);
      if (next.has(productId)) next.delete(productId);
      else next.add(productId);
      return next;
    });
  };

  const togglePair = (alertId: string) => {
    setSelectedPairs((prev) => {
      const next = new Set(prev);
      if (next.has(alertId)) next.delete(alertId);
      else next.add(alertId);
      return next;
    });
  };

  const toggleAllPairs = () => {
    const every = data.duplicates.length > 0 && data.duplicates.every((pair) => selectedPairs.has(pair.alert_id));
    setSelectedPairs(every ? new Set() : new Set(data.duplicates.map((pair) => pair.alert_id)));
  };

  const toggleAllFragile = () => {
    const every = data.fragile.length > 0 && data.fragile.every((item) => selectedFragile.has(item.product_id));
    setSelectedFragile(every ? new Set() : new Set(data.fragile.map((item) => item.product_id)));
  };

  /** "Confirmar que são Diferentes" em lote — fecha os alertas, nada arquiva. */
  const dismissBatch = async () => {
    if (selectedPairs.size === 0) return;
    setBulkBusy('dismiss');
    try {
      const result = await apiFetch<{ dismissed: number }>('/api/duplicates/dismiss-batch', {
        method: 'POST',
        json: { ids: [...selectedPairs] },
      });
      onNotice(`${result.dismissed.toLocaleString('pt-BR')} par(es) confirmados como produtos diferentes. Nada foi arquivado.`);
      setSelectedPairs(new Set());
      await load();
    } catch {
      onNotice('Não foi possível confirmar os pares selecionados.');
    } finally {
      setBulkBusy(null);
    }
  };

  /** "Mesclar e Arquivar" em lote — respeita o mestre escolhido em cada par. */
  const mergeBatch = async () => {
    const mergeable = data.duplicates
      .filter((pair) => selectedPairs.has(pair.alert_id) && pair.ai_verdict === 'same_product')
      .map((pair) => {
        const masterId = masters.get(pair.alert_id) ?? pair.product_id;
        const archiveProductId = masterId === pair.product_id ? pair.other_product_id : pair.product_id;
        return archiveProductId ? { alertId: pair.alert_id, archiveProductId } : null;
      })
      .filter((pair): pair is { alertId: string; archiveProductId: string } => pair !== null);
    if (mergeable.length === 0) {
      onNotice('Nenhum par selecionado foi confirmado como o mesmo produto pela IA.');
      return;
    }
    const skipped = selectedPairs.size - mergeable.length;
    const warning = skipped > 0 ? ` (${skipped} sem confirmação da IA serão ignorados)` : '';
    if (!window.confirm(`Mesclar e arquivar ${mergeable.length} par(es)? Ação local — o Bling não muda.${warning}`)) return;
    setBulkBusy('merge');
    try {
      const result = await apiFetch<{ merged: number; skipped: number }>('/api/duplicates/merge-batch', {
        method: 'POST',
        json: { pairs: mergeable },
      });
      onNotice(
        `${result.merged.toLocaleString('pt-BR')} par(es) mesclados e arquivados` +
          (result.skipped > 0 ? `; ${result.skipped} ignorado(s) por falta de confirmação da IA.` : '.')
      );
      setSelectedPairs(new Set());
      await load();
    } catch {
      onNotice('Não foi possível mesclar os pares selecionados.');
    } finally {
      setBulkBusy(null);
    }
  };

  /** Botão de topo: resolve todos os alertas que a IA marcou como diferentes. */
  const dismissAllDifferent = async () => {
    if (!window.confirm('Confirmar TODOS os pares que a IA marcou como diferentes? Nada será arquivado.')) return;
    setBulkBusy('different');
    try {
      const result = await apiFetch<{ resolved: number }>('/api/duplicates/dismiss-different', { method: 'POST' });
      onNotice(`${result.resolved.toLocaleString('pt-BR')} alerta(s) de produtos diferentes resolvidos.`);
      await load();
    } catch {
      onNotice('Não foi possível limpar os pares diferentes.');
    } finally {
      setBulkBusy(null);
    }
  };

  /** Botão de topo: arquiva todos os candidatos que a IA marcou como descartáveis. */
  const archiveAllDisposable = async () => {
    const count = data.fragile.filter((item) => item.ai_verdict === 'disposable').length;
    if (count === 0) return;
    const extra = inactivateErp ? ' e inativa no Bling' : ' (o Bling não muda)';
    if (!window.confirm(`Arquivar TODOS os ${count} cadastro(s) que a IA marcou como descartáveis${extra}?`)) return;
    setBulkBusy('disposable');
    try {
      const result = await apiFetch<{ archived: number; erpCalls: number }>(
        '/api/admin/ai/saneamento/archive-disposable',
        { method: 'POST', json: { inactivateInErp: inactivateErp } }
      );
      onNotice(
        `${result.archived.toLocaleString('pt-BR')} cadastro(s) descartáveis arquivados` +
          (result.erpCalls > 0 ? ` e ${result.erpCalls} inativados no Bling.` : '.')
      );
      setSelectedFragile(new Set());
      await load();
    } catch (error) {
      onNotice(error instanceof Error ? error.message : 'Não foi possível arquivar os descartáveis.');
    } finally {
      setBulkBusy(null);
    }
  };

  /** Lote em escala: produtos sem NCM ou sem descrição, até AI_BATCH_SIZE (500). */
  const enrichCatalog = async () => {
    if (!window.confirm('O Gemini processará 500 produtos. O custo estimado é de ~US$ 0,05. Tempo estimado: 20 minutos. Iniciar?')) return;
    setBulkBusy('catalog');
    try {
      const result = await apiFetch<{ queued: number }>('/api/admin/ai/enrich-batch-catalog', { method: 'POST' });
      onNotice(`${result.queued.toLocaleString('pt-BR')} produto(s) enfileirados para enriquecimento. Acompanhe em Aprovação IA.`);
    } catch {
      onNotice('Não foi possível iniciar o enriquecimento em massa.');
    } finally {
      setBulkBusy(null);
    }
  };

  /** Botão de topo: enfileira os 'useful' para enriquecimento (só sugestões, nada vai ao Bling). */
  const enrichUseful = async () => {
    const count = data.fragile.filter((item) => item.ai_verdict === 'useful').length;
    if (count === 0) return;
    if (!window.confirm(`Enviar os ${count} cadastro(s) que a IA marcou como úteis para o enriquecimento?`)) return;
    setBulkBusy('useful');
    try {
      const result = await apiFetch<{ queued: number }>('/api/admin/ai/enrich-useful-batch', { method: 'POST' });
      onNotice(`${result.queued.toLocaleString('pt-BR')} produto(s) úteis enfileirados para enriquecimento. Acompanhe em Aprovação IA.`);
    } catch {
      onNotice('Não foi possível enfileirar os produtos úteis.');
    } finally {
      setBulkBusy(null);
    }
  };

  /** Limpeza de kits: dry-run só lista; a execução deleta ou inativa no Bling. */
  const runKitCleanup = async (dryRun: boolean) => {
    setKitBusy(dryRun ? 'dry' : 'run');
    try {
      const report = await apiFetch<NonNullable<typeof kitReport>>(
        `/api/admin/kits/cleanup${dryRun ? '?dry_run=true' : ''}`,
        { method: 'POST', json: {} }
      );
      setKitReport(report);
      if (dryRun) {
        onNotice(
          `${report.total.toLocaleString('pt-BR')} kit(s) encontrados: ${report.plannedInactivate} a inativar, ${report.plannedDelete} a excluir. Revise antes de executar.`
        );
      } else {
        onNotice(
          `Limpeza concluída: ${report.inactivated} inativado(s) no Bling, ${report.deleted} excluído(s), ${report.errors} erro(s).`
        );
        await load();
      }
    } catch (error) {
      onNotice(error instanceof Error ? error.message : 'Não foi possível rodar a limpeza de kits.');
    } finally {
      setKitBusy(null);
    }
  };

  /** Exporta a lista do dry-run para revisão no Excel. */
  const exportKitCsv = () => {
    if (!kitReport) return;
    const escape = (value: string | null) => `"${(value ?? '').replace(/"/g, '""')}"`;
    const rows = [
      'erp_id;sku;nome;acao_prevista',
      ...kitReport.items.map((item) =>
        [item.erpId, escape(item.erpSku), escape(item.name), item.plannedAction === 'inactivate' ? 'INATIVAR' : 'EXCLUIR'].join(';')
      ),
    ];
    const blob = new Blob([`﻿${rows.join('\n')}`], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `limpeza-kits-${new Date().toISOString().slice(0, 10)}.csv`;
    link.click();
    URL.revokeObjectURL(url);
  };

  if (loading) {
    return (
      <p className="rounded-xl border border-border-color bg-bg-surface px-4 py-8 text-center text-sm text-text-muted">
        Lendo saneamento do catálogo...
      </p>
    );
  }

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          onClick={() => void runScan('dedup')}
          disabled={scanBusy !== null}
          className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-700 px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-50"
        >
          <Copy className="h-3.5 w-3.5" />
          Verificar duplicidades (IA)
        </button>
        <button
          type="button"
          onClick={() => void runScan('fragile')}
          disabled={scanBusy !== null}
          className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-700 px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-50"
        >
          <ScanSearch className="h-3.5 w-3.5" />
          Escanear cadastros frágeis
        </button>
        <div className="flex flex-col gap-0.5">
          <button
            type="button"
            onClick={() => void enrichCatalog()}
            disabled={bulkBusy !== null}
            className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-700 px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-50"
          >
            {bulkBusy === 'catalog' ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5" />}
            Iniciar Enriquecimento em Massa (500)
          </button>
          <p className="text-[10px] leading-tight text-text-muted">
            O Gemini processará 500 produtos. Custo ~US$ 0,05 · ~20 minutos.
          </p>
        </div>
        {isAdmin && (
          <label className="ml-auto inline-flex items-center gap-1.5 text-xs text-text-muted">
            <input
              type="checkbox"
              checked={inactivateErp}
              onChange={(event) => setInactivateErp(event.target.checked)}
              className="h-3.5 w-3.5 accent-emerald-700"
            />
            Também inativar no Bling
          </label>
        )}
      </div>

      <section aria-label="Duplicidades">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2.5">
            <input
              type="checkbox"
              checked={data.duplicates.length > 0 && data.duplicates.every((pair) => selectedPairs.has(pair.alert_id))}
              onChange={toggleAllPairs}
              aria-label="Selecionar todas as duplicidades"
              className="h-4 w-4 accent-emerald-700"
            />
            <h2 className="text-sm font-bold text-text-primary">Duplicidades ({data.duplicates.length})</h2>
          </div>
          {data.duplicates.some((pair) => pair.ai_verdict === 'different') && (
            <button
              type="button"
              onClick={() => void dismissAllDifferent()}
              disabled={bulkBusy !== null}
              className="inline-flex items-center gap-1.5 rounded-lg bg-sky-700 px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-50"
            >
              {bulkBusy === 'different' ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
              Limpar Todos os &quot;Diferentes&quot; da IA
            </button>
          )}
        </div>
        {data.duplicates.length === 0 ? (
          <p className="mt-2 rounded-xl border border-border-color bg-bg-surface px-4 py-6 text-center text-xs text-text-muted">
            Nenhuma duplicidade aberta no momento.
          </p>
        ) : (
          <div className="mt-2 space-y-2">
            {data.duplicates.map((pair) => (
              <article key={pair.alert_id} className="rounded-xl border border-border-color bg-bg-surface px-4 py-3">
                <div className="flex items-center gap-2.5 pb-2">
                  <input
                    type="checkbox"
                    checked={selectedPairs.has(pair.alert_id)}
                    onChange={() => togglePair(pair.alert_id)}
                    aria-label={`Selecionar par ${pair.name ?? pair.erp_sku ?? pair.alert_id}`}
                    className="h-4 w-4 shrink-0 accent-emerald-700"
                  />
                  <span className="text-[11px] font-semibold uppercase tracking-wide text-text-muted">
                    Par duplicado
                  </span>
                </div>
                <div className="grid gap-3 sm:grid-cols-2">
                  {[
                    { id: pair.product_id, name: pair.name, sku: pair.erp_sku, erp: pair.erp_id },
                    { id: pair.other_product_id, name: pair.other_name, sku: pair.other_sku, erp: pair.other_erp_id },
                  ].map((side) => (
                    <label key={side.id ?? side.erp} className="flex cursor-pointer items-start gap-2 rounded-lg border border-border-color bg-bg-base px-3 py-2">
                      <input
                        type="radio"
                        name={`master-${pair.alert_id}`}
                        checked={(masters.get(pair.alert_id) ?? pair.product_id) === side.id}
                        onChange={() => setMasters((prev) => new Map(prev).set(pair.alert_id, side.id ?? ''))}
                        className="mt-0.5 h-3.5 w-3.5 accent-emerald-700"
                      />
                      <span className="min-w-0">
                        <span className="block truncate text-xs font-semibold text-text-primary">
                          {side.name ?? '(sem nome)'}
                        </span>
                        <span className="block text-[11px] text-text-muted">{side.sku ?? side.erp}</span>
                      </span>
                    </label>
                  ))}
                </div>
                <div className="mt-2 flex flex-wrap items-center justify-between gap-2">
                  <p className="text-[11px] text-text-muted">
                    {pair.ai_verdict ? VERDICT_LABEL[pair.ai_verdict] : 'Aguardando análise da IA'}
                    {pair.ai_justification ? ` — ${pair.ai_justification}` : ''}
                  </p>
                  {/* A ação segue o veredito da IA: 'different' não pode arquivar;
                      'same_product' destaca a ação destrutiva; sem veredito, espera. */}
                  {pair.ai_verdict === 'different' ? (
                    <button
                      type="button"
                      onClick={() => void confirmDifferent(pair)}
                      disabled={busyId !== null}
                      className="inline-flex items-center gap-1 rounded-lg bg-sky-700 px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-50"
                    >
                      Confirmar que são Diferentes
                    </button>
                  ) : pair.ai_verdict === 'same_product' ? (
                    <button
                      type="button"
                      onClick={() => void mergeArchive(pair)}
                      disabled={busyId !== null || !pair.other_product_id}
                      className="inline-flex items-center gap-1 rounded-lg bg-orange-700 px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-50"
                    >
                      <Archive className="h-3.5 w-3.5" />
                      Mesclar e Arquivar
                    </button>
                  ) : (
                    <span className="rounded-lg border border-border-color bg-bg-base px-3 py-1.5 text-xs font-semibold text-text-muted">
                      Aguardando análise da IA
                    </span>
                  )}
                </div>
              </article>
            ))}
          </div>
        )}
      </section>

      <section aria-label="Cadastros frágeis">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2.5">
            <input
              type="checkbox"
              checked={data.fragile.length > 0 && data.fragile.every((item) => selectedFragile.has(item.product_id))}
              onChange={toggleAllFragile}
              aria-label="Selecionar todos os cadastros frágeis"
              className="h-4 w-4 accent-red-700"
            />
            <h2 className="text-sm font-bold text-text-primary">
              Cadastros frágeis ({data.fragile.length})
            </h2>
          </div>
          <div className="flex items-center gap-2">
            {data.fragile.some((item) => item.ai_verdict === 'useful') && (
              <button
                type="button"
                onClick={() => void enrichUseful()}
                disabled={bulkBusy !== null}
                className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-700/50 bg-bg-surface px-3 py-1.5 text-xs font-semibold text-emerald-700 disabled:opacity-50 dark:text-emerald-300"
              >
                {bulkBusy === 'useful' ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Sparkles className="h-3.5 w-3.5" />}
                Enriquecer Úteis ({data.fragile.filter((item) => item.ai_verdict === 'useful').length})
              </button>
            )}
            {data.fragile.some((item) => item.ai_verdict === 'disposable') && (
              <button
                type="button"
                onClick={() => void archiveAllDisposable()}
                disabled={bulkBusy !== null}
                className="inline-flex items-center gap-1.5 rounded-lg border border-red-700/50 bg-bg-surface px-3 py-1.5 text-xs font-semibold text-red-700 disabled:opacity-50 dark:text-red-300"
              >
                {bulkBusy === 'disposable' ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Trash2 className="h-3.5 w-3.5" />}
                Arquivar Todos os &quot;Descartáveis&quot; ({data.fragile.filter((item) => item.ai_verdict === 'disposable').length})
              </button>
            )}
            <button
              type="button"
              onClick={() => void archiveSelected()}
              disabled={selectedFragile.size === 0 || batchBusy || bulkBusy !== null}
              className="inline-flex items-center gap-1.5 rounded-lg bg-red-700 px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-50"
            >
              {batchBusy ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Trash2 className="h-3.5 w-3.5" />}
              Arquivar selecionados ({selectedFragile.size})
            </button>
          </div>
        </div>
        {data.fragile.length === 0 ? (
          <p className="mt-2 rounded-xl border border-border-color bg-bg-surface px-4 py-6 text-center text-xs text-text-muted">
            Nenhum cadastro frágil pendente. Rode o escaneamento para procurar.
          </p>
        ) : (
          <div className="mt-2 space-y-2">
            {data.fragile.map((item) => (
              <article key={item.candidate_id} className="rounded-xl border border-border-color bg-bg-surface px-4 py-3">
                <div className="flex items-start gap-3">
                  <input
                    type="checkbox"
                    checked={selectedFragile.has(item.product_id)}
                    onChange={() => toggleFragile(item.product_id)}
                    aria-label={`Selecionar ${item.name ?? item.erp_sku ?? item.product_id}`}
                    className="mt-1 h-4 w-4 shrink-0 accent-red-700"
                  />
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-semibold text-text-primary">{item.name ?? '(sem nome)'}</p>
                    <p className="text-xs text-text-muted">{item.erp_sku ?? item.product_id}</p>
                    <div className="mt-1.5 flex flex-wrap gap-1">
                      {item.criteria.map((criterion) => (
                        <span key={criterion} className="rounded-full border border-border-color bg-bg-base px-2 py-0.5 text-[10px] font-semibold text-text-muted">
                          {CRITERIA_LABEL[criterion] ?? criterion}
                        </span>
                      ))}
                    </div>
                    <p className="mt-1.5 text-[11px] text-text-muted">
                      {item.ai_verdict ? VERDICT_LABEL[item.ai_verdict] : 'Sem veredito da IA'}
                      {item.ai_justification ? ` — ${item.ai_justification}` : ''}
                    </p>
                  </div>
                </div>
              </article>
            ))}
          </div>
        )}
      </section>

      <p className="flex items-center gap-1.5 text-[11px] text-text-muted">
        <Sparkles className="h-3 w-3" aria-hidden="true" />
        A IA só classifica — arquivar é sempre decisão do operador e nunca apaga o cadastro.
      </p>

      {(selectedPairs.size > 0 || selectedFragile.size > 0) && (
        <div
          role="region"
          aria-label="Ações em massa"
          className="fixed bottom-6 left-1/2 z-40 flex -translate-x-1/2 flex-wrap items-center justify-center gap-2 rounded-full border border-border-color bg-bg-base px-4 py-2 text-xs text-text-primary shadow-2xl"
        >
          <span className="font-semibold tabular-nums">
            {(selectedPairs.size + selectedFragile.size).toLocaleString('pt-BR')}{' '}
            {selectedPairs.size + selectedFragile.size === 1 ? 'item selecionado' : 'itens selecionados'}
          </span>
          {selectedPairs.size > 0 && (
            <>
              <button
                type="button"
                onClick={() => void dismissBatch()}
                disabled={bulkBusy !== null}
                className="inline-flex items-center gap-1 rounded-full bg-sky-700 px-3 py-1 font-semibold text-white disabled:opacity-50"
              >
                {bulkBusy === 'dismiss' ? <Loader2 className="h-3 w-3 animate-spin" /> : null}
                Confirmar que são Diferentes ({selectedPairs.size})
              </button>
              <button
                type="button"
                onClick={() => void mergeBatch()}
                disabled={bulkBusy !== null}
                className="inline-flex items-center gap-1 rounded-full bg-orange-700 px-3 py-1 font-semibold text-white disabled:opacity-50"
              >
                {bulkBusy === 'merge' ? <Loader2 className="h-3 w-3 animate-spin" /> : <Archive className="h-3 w-3" />}
                Mesclar e Arquivar ({selectedPairs.size})
              </button>
            </>
          )}
          {selectedFragile.size > 0 && (
            <button
              type="button"
              onClick={() => void archiveSelected()}
              disabled={batchBusy || bulkBusy !== null}
              className="inline-flex items-center gap-1 rounded-full bg-red-700 px-3 py-1 font-semibold text-white disabled:opacity-50"
            >
              {batchBusy ? <Loader2 className="h-3 w-3 animate-spin" /> : <Trash2 className="h-3 w-3" />}
              Arquivar Selecionados ({selectedFragile.size})
            </button>
          )}
          <button
            type="button"
            className="inline-flex items-center gap-1 rounded-full border border-border-color px-3 py-1 font-semibold"
            onClick={() => {
              setSelectedPairs(new Set());
              setSelectedFragile(new Set());
            }}
          >
            <X className="h-3 w-3" />
            Limpar Seleção
          </button>
        </div>
      )}

      {isAdmin && (
        <section aria-label="Limpeza de kits" className="rounded-2xl border border-border-color bg-bg-surface p-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <h2 className="text-sm font-bold text-text-primary">Limpeza de Kits</h2>
              <p className="mt-0.5 text-xs text-text-muted">
                Tenta excluir no Bling; se houver vínculos, inativa o cadastro. Local só arquiva.
              </p>
            </div>
            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => void runKitCleanup(true)}
                disabled={kitBusy !== null}
                className="inline-flex items-center gap-1.5 rounded-lg border border-border-color px-3 py-1.5 text-xs font-semibold text-text-primary disabled:opacity-50"
              >
                {kitBusy === 'dry' ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <ScanSearch className="h-3.5 w-3.5" />}
                Analisar Kits (Dry-run)
              </button>
              {kitReport?.dryRun && kitReport.total > 0 && (
                <button
                  type="button"
                  onClick={exportKitCsv}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-border-color px-3 py-1.5 text-xs font-semibold text-text-primary"
                >
                  Exportar Lista (CSV)
                </button>
              )}
              <button
                type="button"
                onClick={() => {
                  if (window.confirm(`Executar a limpeza em ${kitReport?.total ?? 'até 50'} kit(s)? Anúncios MLB só são inativados; kits "(kit…)" tentam exclusão com inativação se bloquear.`)) {
                    void runKitCleanup(false);
                  }
                }}
                disabled={kitBusy !== null}
                className="inline-flex items-center gap-1.5 rounded-lg bg-red-700 px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-50"
              >
                {kitBusy === 'run' ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Trash2 className="h-3.5 w-3.5" />}
                {kitBusy === 'run' ? `Processando ${kitReport?.total ?? 50} kits...` : 'Executar Limpeza'}
              </button>
            </div>
          </div>
          {kitReport && (
            <div className="mt-4 space-y-1.5" role="status">
              <p className="text-xs font-semibold text-text-primary">
                {kitReport.dryRun
                  ? `${kitReport.total.toLocaleString('pt-BR')} kit(s) encontrados — ${kitReport.plannedInactivate} a inativar, ${kitReport.plannedDelete} a excluir. Nenhuma chamada ao Bling foi feita; revise a lista (CSV disponível) antes de executar.`
                  : `${kitReport.inactivated} inativado(s) no Bling · ${kitReport.deleted} excluído(s) · ${kitReport.errors} erro(s)`}
              </p>
              <ul className="max-h-48 space-y-1 overflow-y-auto text-xs text-text-muted" tabIndex={0} role="region" aria-label="Relatório da limpeza de kits">
                {kitReport.items.slice(0, 50).map((item) => (
                  <li key={item.erpId} className="flex items-center justify-between gap-3 rounded-lg border border-border-color/60 bg-bg-base/50 px-3 py-1.5 dark:border-white/[0.07]">
                    <span className="min-w-0 truncate">
                      <span className="mr-2 font-mono text-[11px] text-text-muted">{item.erpSku ?? item.erpId}</span>
                      {item.name ?? '—'}
                    </span>
                    <span className={`shrink-0 font-semibold ${
                      kitReport.dryRun
                        ? (item.plannedAction === 'inactivate' ? 'text-amber-700 dark:text-amber-300' : 'text-red-700 dark:text-red-300')
                        : item.outcome === 'deleted' ? 'text-emerald-700 dark:text-[#52dc86]'
                        : item.outcome === 'inactivated' ? 'text-amber-700 dark:text-amber-300'
                        : item.outcome === 'error' ? 'text-red-700 dark:text-red-300'
                        : 'text-text-muted'
                    }`}>
                      {kitReport.dryRun
                        ? (item.plannedAction === 'inactivate' ? 'INATIVAR' : 'EXCLUIR')
                        : item.outcome === 'deleted' ? 'Excluído'
                        : item.outcome === 'inactivated' ? 'Inativado'
                        : item.outcome === 'error' ? `Erro${item.detail ? `: ${item.detail}` : ''}`
                        : 'Pendente'}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </section>
      )}
    </div>
  );
}
