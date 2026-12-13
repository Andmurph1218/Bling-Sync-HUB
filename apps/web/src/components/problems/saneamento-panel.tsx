'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { Archive, Copy, ScanSearch, Sparkles, Trash2 } from 'lucide-react';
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
  const [inactivateErp, setInactivateErp] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [batchBusy, setBatchBusy] = useState(false);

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
        <h2 className="text-sm font-bold text-text-primary">Duplicidades ({data.duplicates.length})</h2>
        {data.duplicates.length === 0 ? (
          <p className="mt-2 rounded-xl border border-border-color bg-bg-surface px-4 py-6 text-center text-xs text-text-muted">
            Nenhuma duplicidade aberta no momento.
          </p>
        ) : (
          <div className="mt-2 space-y-2">
            {data.duplicates.map((pair) => (
              <article key={pair.alert_id} className="rounded-xl border border-border-color bg-bg-surface px-4 py-3">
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
          <h2 className="text-sm font-bold text-text-primary">
            Cadastros frágeis ({data.fragile.length})
          </h2>
          <button
            type="button"
            onClick={() => void archiveSelected()}
            disabled={selectedFragile.size === 0 || batchBusy}
            className="inline-flex items-center gap-1.5 rounded-lg bg-red-700 px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-50"
          >
            <Trash2 className="h-3.5 w-3.5" />
            Arquivar selecionados ({selectedFragile.size})
          </button>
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
    </div>
  );
}
