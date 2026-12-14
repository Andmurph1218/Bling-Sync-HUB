'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { Check, Sparkles, X } from 'lucide-react';
import { apiFetch } from '../../utils/api-client';

export interface AiSuggestion {
  id: string;
  product_id: string;
  erp_id: string;
  product_name: string | null;
  product_sku: string | null;
  suggested_ncm: string | null;
  ncm_justification: string | null;
  suggested_description: string | null;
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

function hasTabContent(item: AiSuggestion, tab: SuggestionTab): boolean {
  switch (tab) {
    case 'fiscal':
      return Boolean(item.suggested_ncm || item.suggested_description?.trim());
    case 'seo':
      return tagsOf(item).length > 0 || Boolean(item.suggested_meta_description?.trim() || item.suggested_slug?.trim());
    case 'name':
      return Boolean(item.suggested_name?.trim());
    case 'attributes':
      return Boolean(
        item.suggested_weight ||
          item.suggested_dimensions?.trim() ||
          item.suggested_brand?.trim() ||
          item.suggested_ean?.trim()
      );
  }
}

interface BatchResult {
  results: Array<{ id: string; approved?: true; error?: string }>;
  approved: number;
}

/** Sugestões pendentes do Gemini. Nada chega ao Bling sem o clique em Aprovar. */
export function AiApprovalPanel({
  canWrite,
  onChanged,
  onNotice,
}: {
  canWrite: boolean;
  onChanged: (pending: AiSuggestion[]) => void;
  onNotice: (message: string) => void;
}) {
  const [items, setItems] = useState<AiSuggestion[]>([]);
  const [loading, setLoading] = useState(true);
  const [tab, setTab] = useState<SuggestionTab>('fiscal');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [busyId, setBusyId] = useState<string | null>(null);
  const [batchBusy, setBatchBusy] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const data = await apiFetch<{ items: AiSuggestion[] }>('/api/admin/ai/suggestions?status=pending');
      setItems(data.items);
      onChanged(data.items);
    } catch {
      onNotice('Não foi possível ler as sugestões de IA.');
    } finally {
      setLoading(false);
    }
  }, [onChanged, onNotice]);

  useEffect(() => {
    void load();
  }, [load]);

  const toggle = (id: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const visible = items.filter((item) => hasTabContent(item, tab));

  const toggleAll = () => {
    const ids = visible.map((item) => item.id);
    setSelected((prev) =>
      ids.every((id) => prev.has(id)) ? new Set([...prev].filter((id) => !ids.includes(id))) : new Set([...prev, ...ids])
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

  const approveSelected = async () => {
    if (selected.size === 0) return;
    if (!window.confirm(`Aprovar ${selected.size} sugestão(ões)? Cada aprovação grava o NCM e a descrição no Bling.`)) return;
    setBatchBusy(true);
    try {
      const result = await apiFetch<BatchResult>('/api/admin/ai/suggestions/approve-batch', {
        method: 'POST',
        json: { ids: [...selected] },
      });
      const failures = result.results.filter((row) => row.error);
      onNotice(
        failures.length === 0
          ? `${result.approved.toLocaleString('pt-BR')} sugestão(ões) aprovadas e gravadas no Bling.`
          : `${result.approved.toLocaleString('pt-BR')} aprovadas, ${failures.length} com erro: ${failures[0].error}`
      );
      setSelected(new Set());
      await load();
    } catch {
      onNotice('Não foi possível aprovar o lote selecionado.');
    } finally {
      setBatchBusy(false);
    }
  };

  if (loading) {
    return (
      <p className="rounded-xl border border-border-color bg-bg-surface px-4 py-8 text-center text-sm text-text-muted">
        Lendo sugestões de IA...
      </p>
    );
  }

  if (items.length === 0) {
    return (
      <p className="rounded-xl border border-border-color bg-bg-surface px-4 py-8 text-center text-sm text-text-muted">
        Nenhuma sugestão de IA pendente. Use o botão "Enriquecer com IA" para gerar um lote.
      </p>
    );
  }

  return (
    <div className="space-y-3">
      <div className="flex flex-wrap gap-1 rounded-xl border border-border-color bg-bg-base p-1">
        {TABS.map((t) => {
          const count = items.filter((item) => hasTabContent(item, t.id)).length;
          return (
            <button
              key={t.id}
              type="button"
              onClick={() => setTab(t.id)}
              className={`rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors ${
                tab === t.id ? 'bg-bg-surface text-text-primary shadow-sm' : 'text-text-muted hover:text-text-primary'
              }`}
            >
              {t.label}
              <span className="ml-1.5 tabular-nums text-text-muted">({count})</span>
            </button>
          );
        })}
      </div>

      {visible.length === 0 && (
        <p className="rounded-xl border border-border-color bg-bg-surface px-4 py-8 text-center text-sm text-text-muted">
          Nenhuma sugestão nesta categoria.
        </p>
      )}

      {canWrite && visible.length > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={toggleAll}
            className="rounded-lg border border-border-color px-3 py-1.5 text-xs font-semibold text-text-primary"
          >
            {visible.every((item) => selected.has(item.id)) ? 'Desmarcar todos' : 'Selecionar todos'}
          </button>
          <button
            type="button"
            onClick={() => void approveSelected()}
            disabled={selected.size === 0 || batchBusy}
            className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-700 px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-50"
          >
            <Check className="h-3.5 w-3.5" />
            Aprovar selecionadas ({selected.size})
          </button>
        </div>
      )}

      {visible.map((item) => (
        <article key={item.id} className="rounded-xl border border-border-color bg-bg-surface px-4 py-3">
          <div className="flex items-start gap-3">
            {canWrite && (
              <input
                type="checkbox"
                checked={selected.has(item.id)}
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

              {tab === 'fiscal' && item.suggested_description && (
                <details className="mt-2 rounded-lg border border-border-color bg-bg-base px-3 py-2">
                  <summary className="cursor-pointer text-xs font-semibold text-text-primary">
                    Descrição sugerida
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
                  disabled={busyId !== null}
                  className="inline-flex items-center gap-1 rounded-lg bg-emerald-700 px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-50"
                >
                  <Check className="h-3.5 w-3.5" />
                  Aprovar
                </button>
                <button
                  type="button"
                  onClick={() => void rejectOne(item.id)}
                  disabled={busyId !== null}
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

      <p className="flex items-center gap-1.5 text-[11px] text-text-muted">
        <Sparkles className="h-3 w-3" aria-hidden="true" />
        Sugestões geradas por {items[0]?.model || 'IA'}. A aprovação grava no Bling pelo limitador de cota.
      </p>
    </div>
  );
}
