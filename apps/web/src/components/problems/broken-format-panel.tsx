'use client';

import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Menu } from '@base-ui/react/menu';
import { ChevronLeft, ChevronRight, ExternalLink, MoreVertical, Trash2, Ban, X } from 'lucide-react';
import { apiFetch } from '../../utils/api-client';
import { Button } from '../ui/button';
import { MountedOverlay } from '../ui/overlay';

type BlingStatus = 'active' | 'inactivated' | 'deleted' | 'error';
type Action = 'delete' | 'inactivate';

interface BrokenItem {
  productId: string;
  erpId: string;
  sku: string | null;
  name: string | null;
  formato: string | null;
  reason: string | null;
  reasonLabel: string | null;
  blingStatus: BlingStatus;
  blingError: string | null;
  pendingSuggestions: number;
  blingUrl: string;
}

interface BrokenPage {
  items: BrokenItem[];
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
  counts: { V_sem_variacoes: number; E_sem_componentes: number; variacoes_com_erro: number; total: number };
}

interface CleanupStatus {
  id: string;
  action: Action;
  running: boolean;
  total: number;
  processed: number;
  deleted: number;
  inactivated: number;
  skipped: number;
  failed: number;
  errors: Array<{ productId: string; sku: string | null; error: string }>;
}

const PAGE_SIZES = [50, 100, 200];
const n = (value: number) => value.toLocaleString('pt-BR');

/** ~3 req/s no Bling; a exclusão pode precisar de uma segunda chamada (fallback). */
function etaMinutes(count: number): number {
  return Math.max(1, Math.ceil(count / 3 / 60));
}

const STATUS_STYLE: Record<BlingStatus, { label: string; className: string }> = {
  active: { label: 'Ativo', className: 'bg-bg-base text-text-muted border-border-color' },
  inactivated: { label: 'Inativado', className: 'bg-amber-500/10 text-amber-800 border-amber-500/40 dark:text-[#f2a65a]' },
  deleted: { label: 'Excluído', className: 'bg-emerald-500/10 text-emerald-800 border-emerald-500/40 dark:text-[#52dc86]' },
  error: { label: 'Erro', className: 'bg-red-500/10 text-red-800 border-red-500/40 dark:text-red-300' },
};

function StatusBadge({ item }: { item: BrokenItem }) {
  const style = STATUS_STYLE[item.blingStatus];
  return (
    <span
      className={`inline-flex rounded-full border px-2 py-0.5 text-[11px] font-semibold ${style.className}`}
      title={item.blingStatus === 'error' ? item.blingError ?? undefined : undefined}
    >
      {style.label}
      {item.blingStatus === 'error' && item.blingError && <span className="sr-only">: {item.blingError}</span>}
    </span>
  );
}

/**
 * Cadastro quebrado no Bling (V sem variações, E sem componentes, variações
 * recusadas): fora da Aprovação IA, com abrir/excluir/inativar no Bling.
 */
export function BrokenFormatPanel({ isAdmin, onNotice, onCount }: {
  isAdmin: boolean;
  onNotice: (message: string) => void;
  onCount?: (count: number) => void;
}) {
  const [data, setData] = useState<BrokenPage | null>(null);
  const [loading, setLoading] = useState(true);
  const [page, setPage] = useState(1);
  const [pageSize, setPageSize] = useState(50);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [confirm, setConfirm] = useState<{ action: Action; ids: string[] } | null>(null);
  const [batch, setBatch] = useState<CleanupStatus | null>(null);
  const pollRef = useRef<number | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const next = await apiFetch<BrokenPage>(`/api/admin/catalog/broken-format-products?page=${page}&pageSize=${pageSize}`);
      setData(next);
      onCount?.(next.counts.total);
    } catch {
      onNotice('Não foi possível ler os produtos com cadastro quebrado.');
    } finally {
      setLoading(false);
    }
  }, [page, pageSize, onCount, onNotice]);

  useEffect(() => {
    void load();
  }, [load]);

  useEffect(() => {
    if (!batch?.running) return;
    pollRef.current = window.setTimeout(async () => {
      try {
        const next = await apiFetch<CleanupStatus>(`/api/admin/catalog/broken-format/status?batchId=${batch.id}`);
        setBatch(next);
        if (!next.running) {
          onNotice(
            `Concluído: ${n(next.deleted)} excluído(s), ${n(next.inactivated)} inativado(s)` +
              (next.failed > 0 ? `, ${n(next.failed)} com erro.` : '.')
          );
          setSelected(new Set());
          void load();
        }
      } catch {
        setBatch(null);
      }
    }, 3_000);
    return () => {
      if (pollRef.current) window.clearTimeout(pollRef.current);
    };
  }, [batch, load, onNotice]);

  const items = data?.items ?? [];
  const actionable = items.filter((item) => item.blingStatus === 'active' || item.blingStatus === 'error');
  const running = Boolean(batch?.running);
  const pageAllSelected = actionable.length > 0 && actionable.every((item) => selected.has(item.productId));

  const toggle = (id: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const togglePage = () =>
    setSelected((prev) => {
      const ids = actionable.map((item) => item.productId);
      return pageAllSelected ? new Set([...prev].filter((id) => !ids.includes(id))) : new Set([...prev, ...ids]);
    });

  const selectEverything = async () => {
    try {
      const all = await apiFetch<{ ids: string[] }>('/api/admin/catalog/broken-format-products?idsOnly=true');
      setSelected(new Set(all.ids));
    } catch {
      onNotice('Não foi possível selecionar todos os produtos.');
    }
  };

  const run = async (action: Action, ids: string[]) => {
    try {
      const result = await apiFetch<{ batchId: string; queued: number; skipped: number }>(
        `/api/admin/catalog/broken-format/${action === 'delete' ? 'delete-batch' : 'inactivate-batch'}`,
        { method: 'POST', json: { ids } }
      );
      if (result.queued === 0) {
        onNotice('Nenhum produto a processar: os selecionados já foram tratados ou estão em outro lote.');
        return;
      }
      setBatch({
        id: result.batchId, action, running: true, total: result.queued, processed: 0,
        deleted: 0, inactivated: 0, skipped: 0, failed: 0, errors: [],
      });
    } catch (error) {
      onNotice(error instanceof Error ? error.message : 'Não foi possível enviar o lote ao Bling.');
    }
  };

  if (loading && !data) {
    return (
      <p className="rounded-xl border border-border-color bg-bg-surface px-4 py-8 text-center text-sm text-text-muted">
        Lendo produtos com cadastro quebrado...
      </p>
    );
  }

  if (data && data.total === 0) {
    return (
      <p className="rounded-xl border border-border-color bg-bg-surface px-4 py-8 text-center text-sm text-text-muted">
        Nenhum produto com cadastro quebrado. Parabéns!
      </p>
    );
  }

  const counts = data?.counts;
  const progressPct = batch && batch.total > 0 ? Math.round((batch.processed / batch.total) * 100) : 0;
  const remaining = batch ? batch.total - batch.processed : 0;

  return (
    <div className="space-y-3">
      {counts && (
        <p className="text-sm text-text-muted">
          <span className="font-semibold tabular-nums text-text-primary">{n(counts.total)}</span> produtos que o Bling recusa em qualquer
          alteração: {n(counts.V_sem_variacoes)} com variações sem nenhuma variação, {n(counts.E_sem_componentes)} com composição sem
          componentes e {n(counts.variacoes_com_erro)} com variações recusadas. As sugestões de IA deles ficam fora da Aprovação IA e
          voltam sozinhas quando o cadastro for corrigido no Bling.
        </p>
      )}

      {batch && (
        <div className="rounded-xl border border-border-color bg-bg-surface px-4 py-3" role="status">
          <div className="flex items-center justify-between text-sm">
            <span className="font-semibold text-text-primary">
              {batch.running
                ? `Processando ${n(batch.processed)}/${n(batch.total)} · Tempo restante: ~${etaMinutes(remaining)} min`
                : `Concluído: ${n(batch.deleted)} excluído(s), ${n(batch.inactivated)} inativado(s), ${n(batch.failed)} com erro`}
            </span>
            <span className="text-xs tabular-nums text-text-muted">{progressPct}%</span>
          </div>
          <div className="mt-2 h-1.5 overflow-hidden rounded-full bg-bg-base dark:bg-white/[0.07]" aria-hidden="true">
            <div className="h-full rounded-full bg-emerald-600 transition-all dark:bg-emerald-400" style={{ width: `${progressPct}%` }} />
          </div>
          {!batch.running && batch.errors.length > 0 && (
            <ul className="mt-2 space-y-0.5 text-xs text-text-muted">
              {batch.errors.slice(0, 5).map((item) => (
                <li key={item.productId}>{item.sku ?? item.productId}: {item.error}</li>
              ))}
            </ul>
          )}
        </div>
      )}

      <div className="overflow-x-auto rounded-xl border border-border-color bg-bg-surface">
        <table className="w-full min-w-[860px] text-left text-sm">
          <thead className="border-b border-border-color text-xs text-text-muted">
            <tr>
              <th className="w-10 px-3 py-2">
                {isAdmin && (
                  <input
                    type="checkbox"
                    aria-label="Selecionar todos da página"
                    checked={pageAllSelected}
                    disabled={running || actionable.length === 0}
                    onChange={togglePage}
                  />
                )}
              </th>
              <th className="px-3 py-2 font-semibold">SKU</th>
              <th className="px-3 py-2 font-semibold">Nome</th>
              <th className="px-3 py-2 font-semibold">Formato</th>
              <th className="px-3 py-2 font-semibold">Motivo</th>
              <th className="px-3 py-2 font-semibold">Status no Bling</th>
              <th className="px-3 py-2 text-right font-semibold">Sugestões bloqueadas</th>
              <th className="px-3 py-2 text-right font-semibold">Ações</th>
            </tr>
          </thead>
          <tbody>
            {items.map((item) => {
              const canAct = isAdmin && (item.blingStatus === 'active' || item.blingStatus === 'error');
              return (
                <tr key={item.productId} className="border-b border-border-color last:border-0">
                  <td className="px-3 py-2">
                    {canAct && (
                      <input
                        type="checkbox"
                        aria-label={`Selecionar ${item.sku ?? item.erpId}`}
                        checked={selected.has(item.productId)}
                        disabled={running}
                        onChange={() => toggle(item.productId)}
                      />
                    )}
                  </td>
                  <td className="px-3 py-2 font-mono text-xs text-text-primary">{item.sku ?? '—'}</td>
                  <td className="max-w-[280px] truncate px-3 py-2 text-text-primary" title={item.name ?? undefined}>{item.name ?? '—'}</td>
                  <td className="px-3 py-2 text-text-muted">{item.formato ?? '—'}</td>
                  <td className="px-3 py-2 text-text-muted">{item.reasonLabel ?? '—'}</td>
                  <td className="px-3 py-2"><StatusBadge item={item} /></td>
                  <td className="px-3 py-2 text-right tabular-nums text-text-muted">{n(item.pendingSuggestions)}</td>
                  <td className="px-3 py-2">
                    <div className="flex items-center justify-end gap-1">
                      <a
                        href={item.blingUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="inline-flex items-center gap-1 rounded-lg border border-border-color px-2 py-1 text-xs font-semibold text-text-primary hover:bg-bg-base"
                      >
                        <ExternalLink className="h-3.5 w-3.5" aria-hidden="true" />
                        Abrir no Bling
                      </a>
                      {canAct && (
                        <Menu.Root>
                          <Menu.Trigger
                            aria-label={`Mais ações para ${item.sku ?? item.erpId}`}
                            disabled={running}
                            className="rounded-lg p-1.5 text-text-muted hover:bg-bg-base hover:text-text-primary disabled:opacity-50"
                          >
                            <MoreVertical className="h-4 w-4" aria-hidden="true" />
                          </Menu.Trigger>
                          <Menu.Portal>
                            <Menu.Positioner align="end" sideOffset={4}>
                              <Menu.Popup className="min-w-44 rounded-xl border border-border-color bg-bg-surface p-1 text-sm shadow-lg outline-none">
                                <Menu.Item
                                  className="flex cursor-pointer items-center gap-2 rounded-lg px-3 py-2 text-red-700 outline-none data-[highlighted]:bg-bg-base dark:text-red-300"
                                  onClick={() => setConfirm({ action: 'delete', ids: [item.productId] })}
                                >
                                  <Trash2 className="h-4 w-4" aria-hidden="true" /> Excluir no Bling
                                </Menu.Item>
                                <Menu.Item
                                  className="flex cursor-pointer items-center gap-2 rounded-lg px-3 py-2 text-text-primary outline-none data-[highlighted]:bg-bg-base"
                                  onClick={() => setConfirm({ action: 'inactivate', ids: [item.productId] })}
                                >
                                  <Ban className="h-4 w-4" aria-hidden="true" /> Inativar no Bling
                                </Menu.Item>
                              </Menu.Popup>
                            </Menu.Positioner>
                          </Menu.Portal>
                        </Menu.Root>
                      )}
                    </div>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-text-muted">
        <label className="flex items-center gap-2">
          Por página
          <select
            value={pageSize}
            onChange={(event) => {
              setPageSize(Number(event.target.value));
              setPage(1);
            }}
            className="rounded-lg border border-border-color bg-bg-surface px-2 py-1 text-text-primary"
          >
            {PAGE_SIZES.map((size) => <option key={size} value={size}>{size}</option>)}
          </select>
        </label>
        <div className="flex items-center gap-2">
          <button type="button" aria-label="Página anterior" disabled={page <= 1} onClick={() => setPage((p) => p - 1)} className="rounded-lg border border-border-color p-1 disabled:opacity-40">
            <ChevronLeft className="h-4 w-4" />
          </button>
          <span className="tabular-nums">Página {n(data?.page ?? 1)} de {n(data?.totalPages ?? 1)}</span>
          <button type="button" aria-label="Próxima página" disabled={page >= (data?.totalPages ?? 1)} onClick={() => setPage((p) => p + 1)} className="rounded-lg border border-border-color p-1 disabled:opacity-40">
            <ChevronRight className="h-4 w-4" />
          </button>
        </div>
      </div>

      {isAdmin && (selected.size > 0 || (counts?.total ?? 0) > selected.size) && (
        <div className="sticky bottom-4 z-10 flex flex-wrap items-center gap-2 rounded-xl border border-border-color bg-bg-surface px-4 py-3 shadow-lg" role="region" aria-label="Ações em massa">
          {selected.size > 0 ? (
            <>
              <span className="text-sm font-semibold tabular-nums text-text-primary">{n(selected.size)} selecionados</span>
              <button
                type="button"
                disabled={running}
                onClick={() => setConfirm({ action: 'delete', ids: [...selected] })}
                className="inline-flex items-center gap-1.5 rounded-lg bg-red-700 px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-50"
              >
                <Trash2 className="h-3.5 w-3.5" aria-hidden="true" /> Excluir no Bling ({n(selected.size)})
              </button>
              <button
                type="button"
                disabled={running}
                onClick={() => setConfirm({ action: 'inactivate', ids: [...selected] })}
                className="inline-flex items-center gap-1.5 rounded-lg border border-border-color px-3 py-1.5 text-xs font-semibold text-text-primary disabled:opacity-50"
              >
                <Ban className="h-3.5 w-3.5" aria-hidden="true" /> Inativar no Bling ({n(selected.size)})
              </button>
              <button type="button" onClick={() => setSelected(new Set())} className="text-xs font-semibold text-text-muted underline-offset-2 hover:underline">
                Limpar seleção
              </button>
            </>
          ) : (
            <span className="text-sm text-text-muted">Selecione produtos na tabela.</span>
          )}
          {(counts?.total ?? 0) > selected.size && (
            <button
              type="button"
              disabled={running}
              onClick={() => void selectEverything()}
              className="ml-auto rounded-lg border border-border-color px-3 py-1.5 text-xs font-semibold text-text-primary disabled:opacity-50"
            >
              Selecionar todos os {n(counts?.total ?? 0)}
            </button>
          )}
        </div>
      )}

      {confirm && (
        <MountedOverlay onDismiss={() => setConfirm(null)} label={confirm.action === 'delete' ? 'Confirmar exclusão no Bling' : 'Confirmar inativação no Bling'}>
          {(close) => (
            <div className="space-y-4 p-5">
              <div className="flex items-start justify-between gap-3">
                <h2 className="text-base font-semibold text-text-primary">
                  {confirm.action === 'delete' ? 'Excluir no Bling' : 'Inativar no Bling'}
                </h2>
                <button type="button" onClick={close} aria-label="Fechar" className="rounded-md p-1 text-text-muted"><X className="h-4 w-4" /></button>
              </div>
              <p className="text-sm text-text-primary">
                {n(confirm.ids.length)} {confirm.ids.length === 1 ? 'produto será' : 'produtos serão'}{' '}
                {confirm.action === 'delete' ? (confirm.ids.length === 1 ? 'excluído' : 'excluídos') : (confirm.ids.length === 1 ? 'inativado' : 'inativados')} no Bling.
                Tempo estimado: ~{etaMinutes(confirm.ids.length)} min (3 req/s).
              </p>
              {confirm.action === 'delete' ? (
                <p className="rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-text-primary">
                  Produtos com pedidos/NF vinculados não podem ser excluídos — serão inativados automaticamente (fallback). A exclusão não pode ser desfeita.
                </p>
              ) : (
                <p className="text-xs text-text-muted">A inativação pode ser desfeita no Bling. No HUB, os produtos são arquivados.</p>
              )}
              <div className="flex justify-end gap-2">
                <button type="button" onClick={close} className="rounded-lg border border-border-color px-3 py-1.5 text-sm font-semibold text-text-primary">
                  Cancelar
                </button>
                <Button
                  variant={confirm.action === 'delete' ? 'secondary' : 'primary'}
                  onClick={() => {
                    const { action, ids } = confirm;
                    close();
                    void run(action, ids);
                  }}
                  className={confirm.action === 'delete' ? '!border-transparent !bg-red-700 !text-white' : ''}
                >
                  {confirm.action === 'delete' ? 'Excluir no Bling' : 'Inativar no Bling'}
                </Button>
              </div>
            </div>
          )}
        </MountedOverlay>
      )}
    </div>
  );
}
