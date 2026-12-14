'use client';

import React from 'react';
import Link from 'next/link';
import { CheckCircle2, CircleAlert, Clock3, Rocket } from 'lucide-react';
import { Button } from '../ui/button';
import { formatCount } from './cockpit';

export interface GoLiveStatus {
  catalog: { totalActive: number; avgCompleteness: number; ready100: number };
  ai: { backlog: number; pendingSuggestions: number; progressPct: number };
  saneamento: { openDuplicates: number; pendingFragile: number };
  kitsRemaining: number;
  warehousesUnclassified: number;
  livePublishing: boolean;
  pilot: { active: boolean; startedAt: string | null; skus: string[] };
  gates: { backlogOk: boolean; saneamentoOk: boolean; warehousesOk: boolean };
  canStartPilot: boolean;
  expansion?: { eligible: number; newEligible: number; target: number };
}

type GateState = 'ok' | 'warn' | 'idle';

interface Gate {
  key: string;
  label: string;
  state: GateState;
  detail: string;
}

const GATE_ICON: Record<GateState, { icon: typeof CheckCircle2; className: string; sr: string }> = {
  ok: { icon: CheckCircle2, className: 'text-emerald-700 dark:text-[#52dc86]', sr: 'concluído' },
  warn: { icon: CircleAlert, className: 'text-amber-700 dark:text-[#f2a65a]', sr: 'pendente' },
  idle: { icon: Clock3, className: 'text-text-muted', sr: 'aguardando' },
};

function plural(count: number, one: string, many: string): string {
  return `${formatCount(count)} ${count === 1 ? one : many}`;
}

export function goLiveGates(status: GoLiveStatus): Gate[] {
  const sanitation = status.saneamento.openDuplicates + status.saneamento.pendingFragile;
  return [
    {
      key: 'backlog',
      label: 'Backlog IA',
      state: status.gates.backlogOk ? 'ok' : 'warn',
      detail: status.gates.backlogOk ? 'abaixo de 10%' : 'acima de 10%',
    },
    {
      key: 'saneamento',
      label: 'Saneamento',
      state: status.gates.saneamentoOk ? 'ok' : 'warn',
      detail: status.gates.saneamentoOk ? 'zerado' : plural(sanitation, 'pendência', 'pendências'),
    },
    {
      key: 'depositos',
      label: 'Depósitos',
      state: status.gates.warehousesOk ? 'ok' : 'warn',
      detail: status.gates.warehousesOk ? 'classificados' : plural(status.warehousesUnclassified, 'sem classificação', 'sem classificação'),
    },
    { key: 'kits', label: 'Kits', state: 'ok', detail: 'limpos' },
    {
      key: 'piloto',
      label: 'Piloto 48h',
      state: status.pilot.active ? 'ok' : 'idle',
      detail: status.pilot.active ? `${plural(status.pilot.skus.length, 'SKU', 'SKUs')} no ar` : 'não iniciado',
    },
  ];
}

export type GoLiveCta =
  | { kind: 'expand' | 'start'; label: string; enabled: boolean; reason: string | null }
  | { kind: 'approve'; label: string; href: string; reason: string };

/**
 * Um único CTA primário. Quando expandir/iniciar está bloqueado e o gargalo
 * é aprovação de IA, o CTA vira "Aprovar sugestões" e o bloqueio vira o motivo
 * curto abaixo — nunca um parágrafo.
 */
export function goLiveCta(status: GoLiveStatus, pendingSuggestions: number): GoLiveCta {
  const expansion = status.expansion ?? { eligible: 0, newEligible: 0, target: 10 };
  const missingSkus = Math.max(0, expansion.target - expansion.eligible);
  const skuReason =
    missingSkus > 0 ? `Faltam ${plural(missingSkus, 'SKU', 'SKUs')} com CRE > 70` : 'Sem SKUs novos com CRE > 70';

  let blocked: string | null;
  let base: { kind: 'expand' | 'start'; label: string };
  if (status.pilot.active) {
    base = { kind: 'expand', label: expansion.newEligible > 0 ? `Expandir piloto (+${expansion.newEligible})` : 'Expandir piloto' };
    blocked = expansion.newEligible === 0 ? skuReason : !status.gates.backlogOk ? 'Backlog de IA acima de 10%' : null;
  } else {
    base = { kind: 'start', label: 'Iniciar piloto de 48h' };
    const sanitation = status.saneamento.openDuplicates + status.saneamento.pendingFragile;
    blocked = !status.gates.backlogOk
      ? 'Backlog de IA acima de 10%'
      : !status.gates.saneamentoOk
        ? `${plural(sanitation, 'pendência', 'pendências')} no saneamento`
        : !status.gates.warehousesOk
          ? `${plural(status.warehousesUnclassified, 'depósito', 'depósitos')} sem classificação`
          : expansion.eligible === 0
            ? skuReason
            : null;
  }

  if (blocked && pendingSuggestions > 0) {
    return {
      kind: 'approve',
      label: `Aprovar sugestões (${formatCount(pendingSuggestions)})`,
      href: '/problemas?filtro=aprovacao-ia',
      reason: `${base.kind === 'expand' ? 'Expansão' : 'Piloto'}: ${blocked.charAt(0).toLowerCase()}${blocked.slice(1)}`,
    };
  }
  return { ...base, enabled: blocked === null, reason: blocked };
}

export function GoLiveStrip({
  status,
  pendingSuggestions,
  canAct,
  busy,
  onStart,
  onExpand,
  onStop,
}: {
  status: GoLiveStatus;
  pendingSuggestions: number;
  canAct: boolean;
  busy: boolean;
  onStart: () => void;
  onExpand: () => void;
  onStop: () => void;
}) {
  const gates = goLiveGates(status);
  const cta = goLiveCta(status, pendingSuggestions);
  const since = status.pilot.startedAt ? new Date(status.pilot.startedAt).toLocaleDateString('pt-BR') : null;

  return (
    <section className="ui-card" aria-label="Go-Live">
      <div className="flex flex-col gap-5 lg:flex-row lg:items-center lg:gap-8">
        <div className="min-w-0 flex-1">
          <h2 className="flex items-center gap-2 text-sm font-semibold text-text-primary">
            <Rocket className="h-4 w-4 shrink-0 text-text-muted" aria-hidden />
            Go-Live
          </h2>
          <p className="mt-1 text-xs text-text-muted">
            {status.livePublishing
              ? `Publicação real ligada só para o piloto${since ? ` · desde ${since}` : ''}`
              : 'Modo simulação — nada é publicado nos canais'}
          </p>

          <ul className="mt-4 grid grid-cols-2 gap-x-4 gap-y-3 sm:grid-cols-3 lg:grid-cols-5" aria-label="Checklist de go-live">
            {gates.map((gate) => {
              const view = GATE_ICON[gate.state];
              const Icon = view.icon;
              return (
                <li key={gate.key} className="flex min-w-0 items-start gap-2">
                  <Icon className={`mt-0.5 h-4 w-4 shrink-0 ${view.className}`} aria-hidden />
                  <span className="min-w-0">
                    <span className="block text-sm font-medium text-text-primary">
                      {gate.label}
                      <span className="sr-only"> — {view.sr}</span>
                    </span>
                    <span className="block text-xs text-text-muted">{gate.detail}</span>
                  </span>
                </li>
              );
            })}
          </ul>
        </div>

        {canAct && (
          <div className="flex shrink-0 flex-col gap-2 border-t border-border-color/50 pt-4 dark:border-white/[0.07] lg:w-64 lg:border-l lg:border-t-0 lg:pl-8 lg:pt-0">
            {cta.kind === 'approve' ? (
              <Link href={cta.href} className="ui-button w-full" data-variant="primary">
                {cta.label}
              </Link>
            ) : (
              <Button
                variant="primary"
                className="w-full"
                disabled={!cta.enabled || busy}
                aria-busy={busy}
                aria-describedby={cta.reason ? 'go-live-reason' : undefined}
                onClick={cta.kind === 'expand' ? onExpand : onStart}
              >
                {cta.label}
              </Button>
            )}
            {cta.reason && (
              <p id="go-live-reason" className="text-xs text-text-muted">
                {cta.reason}
              </p>
            )}
            {status.pilot.active && (
              <Button variant="ghost" className="w-full text-text-muted" onClick={onStop} disabled={busy}>
                Encerrar piloto
              </Button>
            )}
          </div>
        )}
      </div>
    </section>
  );
}
