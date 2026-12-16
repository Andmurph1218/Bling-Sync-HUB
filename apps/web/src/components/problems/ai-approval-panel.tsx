'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Check, ChevronLeft, ChevronRight, Download, Sparkles, X } from 'lucide-react';
import Link from 'next/link';
import { API_BASE_URL, apiFetch } from '../../utils/api-client';

export interface AiSuggestion {
  id: string;
  product_id: string;
  erp_id: string;
  product_name: string | null;
  product_sku: string | null;
  suggested_ncm: string | null;
  ncm_justification: string | null;
  suggested_description: string | null;
  /** descricaoCurta sugerida (texto puro). */
  suggested_short_description?: string | null;
  /** descricaoCurta que o produto já tem — nunca é sobrescrita. */
  current_short_description?: string | null;
  suggested_name: string | null;
  name_justification: string | null;
  suggested_tags: string[] | string | null;
  suggested_meta_description: string | null;
  suggested_slug: string | null;
  suggested_weight: number | null;
  suggested_dimensions: string | null;
  suggested_brand: string | null;
  suggested_ean: string | null;
  attributes_justification: string | null;
  model: string;
  status: string;
  created_at: string;
}

type SuggestionTab = 'fiscal' | 'seo' | 'name' | 'attributes';

const TABS: Array<{ id: SuggestionTab; label: string }> = [
  { id: 'fiscal', label: 'NCM e Descrição' },
  { id: 'seo', label: 'SEO' },
  { id: 'name', label: 'Nome Padronizado' },
  { id: 'attributes', label: 'Atributos Faltantes' },
];

const PAGE_SIZES = [50, 100, 200];

interface SuggestionsPage {
  items: AiSuggestion[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
  counts: Record<string, number> | null;
  /** Produtos com cadastro quebrado no Bling (fora desta lista, aba própria). */
  brokenFormat?: number | null;
}

interface ApprovalStatus {
  id: string;
  running: boolean;
  total: number;
  processed: number;
  succeeded: number;
  failed: number;
  errors: Array<{ suggestionId: string; sku: string | null; error: string }>;
}

function tagsOf(item: AiSuggestion): string[] {
  if (Array.isArray(item.suggested_tags)) return item.suggested_tags;
  if (typeof item.suggested_tags === 'string') {
    try {
      const parsed = JSON.parse(item.suggested_tags);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return [];
}

/**
 * Sugestões pendentes do Gemini, paginadas por aba. Nada chega ao Bling sem o
 * clique em Aprovar — a aprovação em massa roda na ai-approval-queue (3 req/s).
 */
export function AiApprovalPanel({
  canWrite,
  onChanged,
  onNotice,
}: {
  canWrite: boolean;
  onChanged: (pending: number) => void;
  onNotice: (message: string) => void;
}) {
  const [data, setData] = useState<SuggestionsPage | null>(null);
  const [loading, setLoading] = useState(true);
  const [tab, setTab] = useState<SuggestionTab>('fiscal');
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(50);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [selectAllTab, setSelectAllTab] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [approval, setApproval] = useState<ApprovalStatus | null>(null);
  const pollRef = useRef<number | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const params = new URLSearchParams({
        status: 'pending', tab, page: String(page), pageSize: String(pageSize),
      });
      const next = await apiFetch<SuggestionsPage>(`/api/admin/ai/suggestions?${params}`);
      setData(next);
      onChanged(Object.values(next.counts ?? {}).reduce((sum, n) => sum + n, 0));
    } catch {
      onNotice('Não foi possível ler as sugestões de IA.');
    } finally {
      setLoading(false);
    }
  }, [tab, page, pageSize, onChanged, onNotice]);

  useEffect(() => {
    void load();
  }, [load]);

  /** Polling do lote de aprovação até ele sair de 'running'. */
  useEffect(() => {
    if (!approval?.running) return;
    pollRef.current = window.setTimeout(async () => {
      try {
        const next = await apiFetch<ApprovalStatus>(`/api/admin/ai/approval-status?batchId=${approval.id}`);
        setApproval(next);
        if (!next.running) {
          onNotice(
            `Aprovação concluída: ${next.succeeded.toLocaleString('pt-BR')} aprovadas` +
              (next.failed > 0 ? `, ${next.failed.toLocaleString('pt-BR')} falha(s).` : '.')
          );
          setSelected(new Set());
          setSelectAllTab(false);
          void load();
        }
      } catch {
        setApproval(null);
      }
    }, 3_000);
    return () => {
      if (pollRef.current) window.clearTimeout(pollRef.current);
    };
  }, [approval, load, onNotice]);

  const switchTab = (next: SuggestionTab) => {
    setTab(next);
    setPage(1);
    setSelectAllTab(false);
  };

  const items = data?.items ?? [];
  const total = data?.total ?? 0;
  const totalPages = data?.totalPages ?? 1;
  const counts = data?.counts ?? {};
  const grandTotal = Object.values(counts).reduce((sum, n) => sum + n, 0);
  const selectedCount = selectAllTab ? total : selected.size;

  const toggle = (id: string) => {
    setSelectAllTab(false);
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const togglePage = () => {
    const ids = items.map((item) => item.id);
    setSelectAllTab(false);
    setSelected((prev) =>
      ids.length > 0 && ids.every((id) => prev.has(id))
        ? new Set([...prev].filter((id) => !ids.includes(id)))
        : new Set([...prev, ...ids])
    );
  };

  const approveOne = async (id: string) => {
    setBusyId(id);
    try {
      await apiFetch(`/api/admin/ai/suggestions/${id}/approve`, { method: 'POST' });
      onNotice('Sugestão aprovada e gravada no Bling.');
      setSelected((prev) => {
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
      await load();
    } catch (error) {
      onNotice(error instanceof Error ? error.message : 'Não foi possível aprovar a sugestão.');
    } finally {
      setBusyId(null);
    }
  };

  const rejectOne = async (id: string) => {
    setBusyId(id);
    try {
      await apiFetch(`/api/admin/ai/suggestions/${id}/reject`, { method: 'POST' });
      onNotice('Sugestão rejeitada. Nada foi gravado no Bling.');
      setSelected((prev) => {
        const next = new Set(prev);
        next.delete(id);
        return next;
      });
      await load();
    } catch {
      onNotice('Não foi possível rejeitar a sugestão.');
    } finally {
      setBusyId(null);
    }
  };

  /** V sem variações e E sem componentes: o Bling recusa o PATCH; o operador corrige no Bling. */
  const downloadEmptyParents = async () => {
    try {
      const response = await fetch(`${API_BASE_URL}/api/admin/catalog/broken-format-products.csv`, { credentials: 'include' });
      if (!response.ok) throw new Error('csv_failed');
      const url = URL.createObjectURL(await response.blob());
      const anchor = document.createElement('a');
      anchor.href = url;
      anchor.download = 'produtos-formato-quebrado.csv';
      anchor.click();
      URL.revokeObjectURL(url);
    } catch {
      onNotice('Não foi possível baixar a lista de produtos com formato quebrado.');
    }
  };

  const approveSelected = async () => {
    if (selectedCount === 0 || approval?.running) return;
    const message = selectAllTab
      ? `Aprovar TODAS as ${selectedCount.toLocaleString('pt-BR')} sugestões pendentes desta aba? Os PATCHes saem no Bling a 3/s em segundo plano.`
      : `Aprovar ${selectedCount.toLocaleString('pt-BR')} sugestão(ões)? Os PATCHes saem no Bling a 3/s em segundo plano.`;
    if (!window.confirm(message)) return;
    try {
      const result = await apiFetch<{ batchId: string; queued: number; skipped: number }>(
        '/api/admin/ai/suggestions/approve-batch',
        {
          method: 'POST',
          json: selectAllTab ? { approveAll: true, tab } : { ids: [...selected] },
        }
      );
      setApproval({
        id: result.batchId,
        running: true,
        total: result.queued,
        processed: 0,
        succeeded: 0,
        failed: 0,
        errors: [],
      });
      if (result.queued === 0) {
        onNotice(result.skipped > 0 ? 'As sugestões selecionadas já estavam em processamento ou fechadas.' : 'Nada para aprovar.');
        setApproval(null);
      }
    } catch {
      onNotice('Não foi possível enfileirar a aprovação em massa.');
    }
  };

  if (loading && !data) {
    return (
      <p className="rounded-xl border border-border-color bg-bg-surface px-4 py-8 text-center text-sm text-text-muted">
        Lendo sugestões de IA...
      </p>
    );
  }

  if (data && grandTotal === 0 && items.length === 0) {
    return (
      <p className="rounded-xl border border-border-color bg-bg-surface px-4 py-8 text-center text-sm text-text-muted">
        Nenhuma sugestão de IA pendente. Gere um lote em Processamento em Background → Rotinas agendadas → Enriquecimento IA diário → "Rodar agora".
      </p>
    );
  }

  const progressPct = approval && approval.total > 0 ? Math.round((approval.processed / approval.total) * 100) : 0;

  return (
    <div className="space-y-3">
      {(data?.brokenFormat ?? 0) > 0 && (
        <Link
          href="/problemas?filtro=quebrados"
          className="flex items-center justify-between rounded-xl border border-amber-500/40 bg-amber-500/10 px-4 py-2.5 text-sm text-text-primary hover:bg-amber-500/15"
        >
          <span>
            Produtos com cadastro quebrado no Bling:{' '}
            <span className="font-semibold tabular-nums">{(data?.brokenFormat ?? 0).toLocaleString('pt-BR')}</span>
          </span>
          <span className="font-semibold">→</span>
        </Link>
      )}
      <div className="flex flex-wrap gap-1 rounded-xl border border-border-color bg-bg-base p-1">
        {TABS.map((t) => (
          <button
            key={t.id}
            type="button"
            onClick={() => switchTab(t.id)}
            className={`rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors ${
              tab === t.id ? 'bg-bg-surface text-text-primary shadow-sm' : 'text-text-muted hover:text-text-primary'
            }`}
          >
            {t.label}
            <span className="ml-1.5 tabular-nums text-text-muted">({(counts[t.id] ?? 0).toLocaleString('pt-BR')})</span>
          </button>
        ))}
      </div>
      <p className="text-[11px] text-text-muted">
        Cada produto pode ter sugestões em mais de uma aba. Os números refletem os campos faltantes por produto.
      </p>

      {approval && (
        <div className="rounded-xl border border-emerald-500/40 bg-emerald-500/10 px-4 py-3" role="status">
          <div className="flex items-center justify-between text-sm">
            <span className="font-semibold text-text-primary">
              {approval.running
                ? `Aprovando ${approval.total.toLocaleString('pt-BR')} itens no Bling… ${approval.processed.toLocaleString('pt-BR')}/${approval.total.toLocaleString('pt-BR')} (3 req/s)`
                : `Aprovação concluída: ${approval.succeeded.toLocaleString('pt-BR')} aprovadas, ${approval.failed.toLocaleString('pt-BR')} falha(s)`}
            </span>
            <span className="text-xs tabular-nums text-text-muted">{progressPct}%</span>
          </div>
          <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-bg-base dark:bg-white/[0.07]">
            <div className="h-full rounded-full bg-emerald-600 transition-all dark:bg-emerald-400" style={{ width: `${progressPct}%` }} />
          </div>
          {!approval.running && approval.errors.length > 0 && (
            <ul className="mt-2 space-y-0.5 text-xs text-text-muted">
              {approval.errors.slice(0, 5).map((item) => (
                <li key={item.suggestionId}>{item.sku ?? item.suggestionId}: {item.error}</li>
              ))}
              {approval.errors.length > 5 && <li>…e mais {approval.errors.length - 5} falha(s).</li>}
            </ul>
          )}
        </div>
      )}

      {items.length === 0 && !loading && (
        <p className="rounded-xl border border-border-color bg-bg-surface px-4 py-8 text-center text-sm text-text-muted">
          Nenhuma sugestão nesta categoria.
        </p>
      )}

      {canWrite && items.length > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={togglePage}
            disabled={Boolean(approval?.running)}
            className="rounded-lg border border-border-color px-3 py-1.5 text-xs font-semibold text-text-primary disabled:opacity-50"
          >
            {items.every((item) => selected.has(item.id)) ? 'Desmarcar página' : `Selecionar página (${items.length})`}
          </button>
          {total > items.length && (
            <button
              type="button"
              onClick={() => {
                setSelected(new Set());
                setSelectAllTab(true);
              }}
              disabled={Boolean(approval?.running)}
              className={`rounded-lg border px-3 py-1.5 text-xs font-semibold disabled:opacity-50 ${
                selectAllTab
                  ? 'border-amber-500 bg-amber-500/10 text-text-primary'
                  : 'border-border-color text-text-primary'
              }`}
            >
              {selectAllTab
                ? `Todos os ${total.toLocaleString('pt-BR')} pendentes selecionados ✕`
                : `Selecionar todos os ${total.toLocaleString('pt-BR')} pendentes`}
            </button>
          )}
          <button
            type="button"
            onClick={() => void approveSelected()}
            disabled={selectedCount === 0 || Boolean(approval?.running)}
            className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-700 px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-50"
          >
            <Check className="h-3.5 w-3.5" />
            Aprovar selecionadas ({selectedCount.toLocaleString('pt-BR')})
          </button>
          {selectAllTab && (
            <span className="text-[11px] text-amber-600 dark:text-amber-400">
              Seleção cobre todas as páginas desta aba — revise com atenção.
            </span>
          )}
        </div>
      )}

      {items.map((item) => (
        <article key={item.id} className="rounded-xl border border-border-color bg-bg-surface px-4 py-3">
          <div className="flex items-start gap-3">
            {canWrite && (
              <input
                type="checkbox"
                checked={selectAllTab || selected.has(item.id)}
                onChange={() => toggle(item.id)}
                aria-label={`Selecionar sugestão de ${item.product_name ?? item.product_sku ?? item.erp_id}`}
                className="mt-1 h-4 w-4 shrink-0 accent-emerald-700"
              />
            )}
            <div className="min-w-0 flex-1">
              <p className="text-sm font-semibold text-text-primary">{item.product_name ?? '(sem nome)'}</p>
              <p className="text-xs text-text-muted">{item.product_sku ?? item.erp_id}</p>

              {tab === 'fiscal' && item.suggested_ncm && (
                <div className="mt-2 rounded-lg border border-border-color bg-bg-base px-3 py-2">
                  <p className="text-xs font-semibold text-text-primary">
                    NCM sugerido: <span className="tabular-nums">{item.suggested_ncm}</span>
                  </p>
                  {item.ncm_justification && (
                    <p className="mt-0.5 text-xs text-text-muted">{item.ncm_justification}</p>
                  )}
                </div>
              )}

              {tab === 'fiscal' && (item.suggested_short_description || item.current_short_description) && (
                <div className="mt-2 rounded-lg border border-border-color bg-bg-base px-3 py-2 text-xs">
                  <p className="font-semibold text-text-primary">
                    Descrição curta (Bling: descricaoCurta, texto puro)
                  </p>
                  {item.current_short_description?.trim() ? (
                    <p className="mt-1 text-text-muted">
                      O produto já tem descrição curta e ela é mantida: {item.current_short_description}
                    </p>
                  ) : (
                    <p className="mt-1 whitespace-pre-line text-text-muted">
                      {item.suggested_short_description}
                      <span className="ml-1 tabular-nums">({item.suggested_short_description?.length ?? 0} caracteres)</span>
                    </p>
                  )}
                </div>
              )}

              {tab === 'fiscal' && item.suggested_description && (
                <details className="mt-2 rounded-lg border border-border-color bg-bg-base px-3 py-2">
                  <summary className="cursor-pointer text-xs font-semibold text-text-primary">
                    Descrição completa (Bling: descricaoComplementar, HTML)
                  </summary>
                  <div
                    className="prose-sm mt-2 text-xs text-text-muted [&_li]:ml-4 [&_li]:list-disc"
                    dangerouslySetInnerHTML={{ __html: item.suggested_description }}
                  />
                </details>
              )}

              {tab === 'seo' && (
                <div className="mt-2 space-y-2 rounded-lg border border-border-color bg-bg-base px-3 py-2">
                  {tagsOf(item).length > 0 && (
                    <p className="text-xs font-semibold text-text-primary">
                      Tags:{' '}
                      <span className="font-normal text-text-muted">{tagsOf(item).join(', ')}</span>
                    </p>
                  )}
                  {item.suggested_meta_description && (
                    <p className="text-xs font-semibold text-text-primary">
                      Meta description:{' '}
                      <span className="font-normal text-text-muted">{item.suggested_meta_description}</span>
                    </p>
                  )}
                  {item.suggested_slug && (
                    <p className="text-xs font-semibold text-text-primary">
                      Slug: <span className="font-normal text-text-muted">/{item.suggested_slug}</span>
                    </p>
                  )}
                </div>
              )}

              {tab === 'name' && item.suggested_name && (
                <div className="mt-2 rounded-lg border border-border-color bg-bg-base px-3 py-2">
                  <p className="text-xs font-semibold text-text-primary">
                    Nome sugerido: <span className="font-normal text-text-muted">{item.suggested_name}</span>
                  </p>
                  {item.name_justification && (
                    <p className="mt-0.5 text-xs text-text-muted">{item.name_justification}</p>
                  )}
                </div>
              )}

              {tab === 'attributes' && (
                <div className="mt-2 rounded-lg border border-border-color bg-bg-base px-3 py-2">
                  <p className="text-xs font-semibold text-text-primary">
                    Atributos sugeridos:{' '}
                    <span className="font-normal text-text-muted">
                      {[
                        item.suggested_weight ? `peso ${item.suggested_weight}g` : null,
                        item.suggested_dimensions ? `dimensões ${item.suggested_dimensions}mm` : null,
                        item.suggested_brand ? `marca ${item.suggested_brand}` : null,
                        item.suggested_ean ? `EAN ${item.suggested_ean}` : 'EAN não sugerido (não inventado)',
                      ]
                        .filter(Boolean)
                        .join(' · ')}
                    </span>
                  </p>
                  {item.attributes_justification && (
                    <p className="mt-0.5 text-xs text-text-muted">{item.attributes_justification}</p>
                  )}
                </div>
              )}
            </div>

            {canWrite && (
              <div className="flex shrink-0 gap-2">
                <button
                  type="button"
                  onClick={() => void approveOne(item.id)}
                  disabled={busyId !== null || Boolean(approval?.running)}
                  className="inline-flex items-center gap-1 rounded-lg bg-emerald-700 px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-50"
                >
                  <Check className="h-3.5 w-3.5" />
                  Aprovar
                </button>
                <button
                  type="button"
                  onClick={() => void rejectOne(item.id)}
                  disabled={busyId !== null || Boolean(approval?.running)}
                  className="inline-flex items-center gap-1 rounded-lg border border-border-color px-3 py-1.5 text-xs font-semibold text-text-primary disabled:opacity-50"
                >
                  <X className="h-3.5 w-3.5" />
                  Rejeitar
                </button>
              </div>
            )}
          </div>
        </article>
      ))}

      {totalPages > 1 && (
        <nav className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-border-color bg-bg-surface px-4 py-2" aria-label="Paginação de sugestões">
          <p className="text-xs text-text-muted">
            Página {page} de {totalPages.toLocaleString('pt-BR')} · {total.toLocaleString('pt-BR')} pendentes nesta aba
          </p>
          <div className="flex items-center gap-2">
            <select
              value={pageSize}
              onChange={(event) => {
                setPageSize(Number(event.target.value));
                setPage(1);
              }}
              aria-label="Itens por página"
              className="rounded-lg border border-border-color bg-bg-base px-2 py-1 text-xs text-text-primary"
            >
              {PAGE_SIZES.map((size) => (
                <option key={size} value={size}>{size}/página</option>
              ))}
            </select>
            <button
              type="button"
              onClick={() => setPage((current) => Math.max(1, current - 1))}
              disabled={page <= 1}
              aria-label="Página anterior"
              className="inline-flex items-center gap-1 rounded-lg border border-border-color px-2.5 py-1 text-xs font-semibold text-text-primary disabled:opacity-50"
            >
              <ChevronLeft className="h-3.5 w-3.5" /> Anterior
            </button>
            <button
              type="button"
              onClick={() => setPage((current) => Math.min(totalPages, current + 1))}
              disabled={page >= totalPages}
              aria-label="Próxima página"
              className="inline-flex items-center gap-1 rounded-lg border border-border-color px-2.5 py-1 text-xs font-semibold text-text-primary disabled:opacity-50"
            >
              Próxima <ChevronRight className="h-3.5 w-3.5" />
            </button>
          </div>
        </nav>
      )}

      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-text-muted">
        <p className="flex items-center gap-1.5">
          <Sparkles className="h-3 w-3" aria-hidden="true" />
          Sugestões geradas por {items[0]?.model || 'IA'}. A aprovação grava no Bling pelo limitador de cota (3 req/s); o SEO fica no HUB e só vai à Nuvemshop quando o produto é publicado.
        </p>
        <button
          type="button"
          onClick={() => void downloadEmptyParents()}
          className="inline-flex min-h-0 items-center gap-1.5 font-semibold text-text-muted underline-offset-2 hover:text-text-primary hover:underline"
        >
          <Download className="h-3.5 w-3.5" aria-hidden />
          Produtos com formato quebrado no Bling (CSV)
        </button>
      </div>
    </div>
  );
}
