'use client';

import React, { useCallback, useEffect, useState } from 'react';
import { Eye, Pause, Play, Send, Undo2 } from 'lucide-react';
import { apiFetch } from '../../utils/api-client';
import { Button } from '../ui/button';

type Classification = 'overwrite' | 'fill' | 'preserve' | 'skip';

interface SeoValues {
  seo_title?: string;
  seo_description?: string;
  tags?: string;
}

interface Preview {
  total: number;
  will_overwrite: number;
  will_preserve: number;
  will_fill: number;
  will_skip: number;
  errors: number;
  sample: Array<{ sku: string | null; current?: SeoValues; will_be?: SeoValues; classification: Classification }>;
}

interface PushStatus {
  id: string;
  kind: 'push' | 'rollback';
  status: string;
  running: boolean;
  paused: boolean;
  total: number;
  processed: number;
  sent: number;
  skipped: number;
  failed: number;
  items: Array<{ sku: string | null; status: string; detail: string | null }>;
}

const LABEL: Record<Classification, string> = {
  overwrite: 'Modelo automático → substituído',
  fill: 'Campo vazio → preenchido',
  preserve: 'Edição manual → preservada',
  skip: 'Nada a fazer',
};

const PREVIEW_SIZES = [20, 50, 100, 200];

function truncate(text: string | undefined, max = 90): string {
  if (!text) return '—';
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/**
 * SEO do HUB → Nuvemshop (anúncios já publicados), modo seguro: substitui só o
 * SEO do modelo automático, preenche vazio, preserva edição manual e nunca
 * altera a URL. Backup antes de cada gravação permite desfazer o lote.
 */
export function SeoPushPanel({ onNotice }: { onNotice: (message: string) => void }) {
  const [previewSize, setPreviewSize] = useState(20);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [previewing, setPreviewing] = useState(false);
  const [runLimit, setRunLimit] = useState(100);
  const [status, setStatus] = useState<PushStatus | null>(null);
  const [busy, setBusy] = useState(false);

  const loadStatus = useCallback(async (batchId?: string) => {
    try {
      const next = await apiFetch<PushStatus>(`/api/admin/ai/seo-push-status${batchId ? `?batchId=${batchId}` : ''}`);
      setStatus(next);
    } catch {
      // 404 = nenhum envio ainda.
    }
  }, []);

  useEffect(() => {
    void loadStatus();
  }, [loadStatus]);

  useEffect(() => {
    if (!status?.running) return;
    const timer = window.setTimeout(() => void loadStatus(status.id), 4_000);
    return () => window.clearTimeout(timer);
  }, [status, loadStatus]);

  const runPreview = async () => {
    setPreviewing(true);
    try {
      setPreview(await apiFetch<Preview>(`/api/admin/ai/seo-push-preview?limit=${previewSize}`));
    } catch {
      onNotice('Não foi possível gerar o preview do SEO.');
    } finally {
      setPreviewing(false);
    }
  };

  const act = async (path: string, body: unknown, confirmText: string | null, success: (data: { batchId?: string }) => string) => {
    if (confirmText && !window.confirm(confirmText)) return;
    setBusy(true);
    try {
      const data = await apiFetch<{ batchId?: string }>(path, { method: 'POST', json: body });
      onNotice(success(data));
      await loadStatus(data.batchId ?? status?.id);
    } catch (error) {
      onNotice(error instanceof Error ? error.message : 'Não foi possível concluir a ação.');
    } finally {
      setBusy(false);
    }
  };

  const progress = status && status.total > 0 ? Math.round((status.processed / status.total) * 100) : 0;
  const active = Boolean(status?.running || status?.paused);

  return (
    <section className="ui-card space-y-4" aria-label="Envio de SEO para a Nuvemshop">
      <header>
        <h3 className="text-sm font-semibold text-text-primary">Envio de SEO para a Nuvemshop</h3>
        <p className="mt-1 text-xs text-text-muted">
          Substitui só o SEO gerado pelo modelo automático (&quot;| JHSHOPPING&quot; + &quot;Compre … código&quot;), preenche campo vazio e
          preserva edição manual. A URL do anúncio nunca muda. Nada vai ao Bling nem ao Mercado Livre.
        </p>
      </header>

      <div className="flex flex-wrap items-center gap-2">
        <select
          value={previewSize}
          onChange={(event) => setPreviewSize(Number(event.target.value))}
          aria-label="Anúncios no preview"
          className="rounded-lg border border-border-color bg-bg-base px-2 py-1.5 text-xs text-text-primary"
        >
          {PREVIEW_SIZES.map((size) => (
            <option key={size} value={size}>{size} anúncios</option>
          ))}
        </select>
        <Button onClick={() => void runPreview()} disabled={previewing} aria-busy={previewing}>
          <Eye className="h-4 w-4" aria-hidden />
          {previewing ? 'Lendo a Nuvemshop…' : 'Gerar preview'}
        </Button>
        <span className="text-xs text-text-muted">Gasta 1 leitura de cota da Nuvemshop por anúncio (nenhuma do Bling).</span>
      </div>

      {preview && (
        <div className="space-y-3">
          <dl className="grid grid-cols-2 gap-2 text-sm sm:grid-cols-5">
            {[
              ['Substituir', preview.will_overwrite],
              ['Preencher', preview.will_fill],
              ['Preservar', preview.will_preserve],
              ['Nada a fazer', preview.will_skip],
              ['Erros de leitura', preview.errors],
            ].map(([label, value]) => (
              <div key={label} className="rounded-lg border border-border-color/60 px-3 py-2 dark:border-white/[0.08]">
                <dt className="text-xs text-text-muted">{label}</dt>
                <dd className="font-semibold tabular-nums text-text-primary">{Number(value).toLocaleString('pt-BR')}</dd>
              </div>
            ))}
          </dl>
          <p className="text-xs text-text-muted">{preview.total.toLocaleString('pt-BR')} anúncios lidos.</p>
          {preview.sample.length > 0 && (
            <ul className="space-y-2">
              {preview.sample.map((item, index) => (
                <li key={`${item.sku}-${index}`} className="rounded-lg border border-border-color/60 px-3 py-2 text-xs dark:border-white/[0.08]">
                  <p className="font-semibold text-text-primary">
                    {item.sku ?? '(sem SKU)'} · {LABEL[item.classification]}
                  </p>
                  <p className="mt-1 text-text-muted">Título atual: {truncate(item.current?.seo_title)}</p>
                  {item.classification !== 'preserve' && item.classification !== 'skip' && (
                    <p className="text-text-primary">Título novo: {truncate(item.will_be?.seo_title)}</p>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2 border-t border-border-color/50 pt-4 dark:border-white/[0.07]">
        <label className="flex items-center gap-2 text-xs text-text-muted">
          Produtos neste lote
          <input
            type="number"
            min={1}
            max={50000}
            value={runLimit}
            onChange={(event) => setRunLimit(Math.max(1, Number(event.target.value) || 1))}
            className="w-24 rounded-lg border border-border-color bg-bg-base px-2 py-1.5 text-xs text-text-primary"
          />
        </label>
        <Button
          variant="primary"
          disabled={busy || active}
          onClick={() =>
            void act(
              '/api/admin/ai/resend-seo-nuvemshop',
              { limit: runLimit, mode: 'safe' },
              `Enviar SEO em modo seguro para até ${runLimit.toLocaleString('pt-BR')} anúncios da Nuvemshop? O valor anterior de cada campo é guardado para desfazer.`,
              (data) => `Envio de SEO iniciado (lote ${data.batchId?.slice(0, 8) ?? ''}).`
            )
          }
        >
          <Send className="h-4 w-4" aria-hidden />
          Executar envio seguro
        </Button>
      </div>

      {status && (
        <div className="space-y-2" role="status">
          <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
            <span className="font-semibold text-text-primary">
              {status.kind === 'rollback' ? 'Desfazendo lote' : 'Lote de SEO'} ·{' '}
              {status.paused ? 'pausado' : status.running ? 'em andamento' : 'concluído'} ·{' '}
              {status.processed.toLocaleString('pt-BR')}/{status.total.toLocaleString('pt-BR')}
            </span>
            <span className="text-xs tabular-nums text-text-muted">
              {status.sent.toLocaleString('pt-BR')} {status.kind === 'rollback' ? 'restaurados' : 'gravados'} ·{' '}
              {status.skipped.toLocaleString('pt-BR')} sem mudança · {status.failed.toLocaleString('pt-BR')} falhas
            </span>
          </div>
          <div className="h-1.5 overflow-hidden rounded-full bg-bg-base dark:bg-white/[0.07]">
            <div className="ui-progress h-full w-full rounded-full bg-emerald-600 dark:bg-emerald-400" style={{ transform: `scaleX(${progress / 100})` }} />
          </div>
          <div className="flex flex-wrap gap-2">
            {status.running && (
              <Button disabled={busy} onClick={() => void act(`/api/admin/ai/seo-push-pause?batchId=${status.id}`, {}, null, () => 'Lote pausado. Os envios já na fila terminam.')}>
                <Pause className="h-4 w-4" aria-hidden />
                Pausar
              </Button>
            )}
            {status.paused && (
              <Button disabled={busy} onClick={() => void act(`/api/admin/ai/seo-push-resume?batchId=${status.id}`, {}, null, () => 'Lote retomado.')}>
                <Play className="h-4 w-4" aria-hidden />
                Retomar
              </Button>
            )}
            {status.kind === 'push' && !active && status.sent > 0 && (
              <Button
                variant="ghost"
                disabled={busy}
                onClick={() =>
                  void act(
                    `/api/admin/ai/seo-rollback?batchId=${status.id}`,
                    {},
                    'Desfazer este lote? O SEO anterior volta onde a Nuvemshop ainda tem o valor que o HUB gravou; campos editados depois não são tocados.',
                    () => 'Desfazendo o lote de SEO.'
                  )
                }
              >
                <Undo2 className="h-4 w-4" aria-hidden />
                Desfazer este lote
              </Button>
            )}
          </div>
          {status.items.length > 0 && (
            <ul className="space-y-0.5 text-xs text-text-muted">
              {status.items.slice(0, 5).map((item, index) => (
                <li key={`${item.sku}-${index}`}>{item.sku ?? '(sem SKU)'}: {item.detail ?? item.status}</li>
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}
