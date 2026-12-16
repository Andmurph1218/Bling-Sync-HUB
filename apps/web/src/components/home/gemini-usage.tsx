'use client';

import React from 'react';
import { CircleAlert } from 'lucide-react';
import { formatCount } from './cockpit';

export interface GeminiUsage {
  day: string;
  calls: number;
  tokens: number;
  costBrl: number;
  limits: { calls: number; tokens: number };
  pctCalls: number;
  pctTokens: number;
  near: boolean;
  capReached: boolean;
  anomaly: boolean;
  /** A Batch API falhou hoje e o pipeline caiu para o tier normal (sem desconto). */
  batchFallback?: boolean;
  average7dBrl: number;
  resumeAt: string | null;
  /** Próximo reset do hard cap (meia-noite do Pacífico), sempre preenchido. */
  resetAt?: string | null;
  autoEnrich: boolean;
}

const brl = new Intl.NumberFormat('pt-BR', { style: 'currency', currency: 'BRL' });

function compactTokens(value: number): string {
  if (value >= 1_000_000) return `${(value / 1_000_000).toLocaleString('pt-BR', { maximumFractionDigits: 1 })} mi`;
  if (value >= 1_000) return `${(value / 1_000).toLocaleString('pt-BR', { maximumFractionDigits: 0 })} mil`;
  return formatCount(value);
}

/** Alerta a mostrar como toast ao abrir a Home (null quando está tudo normal). */
export function geminiUsageAlert(usage: GeminiUsage): { title: string; body: string } | null {
  if (usage.capReached) {
    return {
      title: 'Gemini: limite diário atingido',
      body: 'O enriquecimento por IA está pausado e volta à meia-noite (horário do Pacífico).',
    };
  }
  if (usage.batchFallback) {
    return {
      title: 'Batch API falhou, usando tier normal (50% mais caro). Verifique o AI Studio.',
      body: 'Os produtos do lote seguiram pelas chamadas normais do Gemini, sem o desconto da Batch API.',
    };
  }
  if (usage.anomaly) {
    return {
      title: 'Gemini: custo acima do normal',
      body: `Hoje ${brl.format(usage.costBrl)}, mais que o dobro da média de 7 dias (${brl.format(usage.average7dBrl)}).`,
    };
  }
  if (usage.near) {
    return { title: 'Gemini: 80% do limite diário', body: `${Math.max(usage.pctCalls, usage.pctTokens)}% do limite já usado hoje.` };
  }
  return null;
}

function resetCountdown(resetAt: string | null | undefined): string | null {
  const ms = resetAt ? new Date(resetAt).getTime() - Date.now() : NaN;
  if (!Number.isFinite(ms) || ms <= 0) return null;
  const totalMin = Math.ceil(ms / 60_000);
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return h > 0 ? `~${h}h ${String(m).padStart(2, '0')}min` : `~${m}min`;
}

function MetricRow({ label, used, limit, pct }: { label: string; used: string; limit: string; pct: number }) {
  const hot = pct >= 80;
  return (
    <p className={`tabular-nums ${hot ? 'font-semibold text-rose-700 dark:text-rose-300' : ''}`}>
      {label}: {used} / {limit} ({pct}%){pct >= 100 && ' — limite atingido'}
    </p>
  );
}

/** Consumo do Gemini hoje contra o hard cap. Fica dentro do card de IA da Home. */
export function GeminiUsageLine({ usage }: { usage: GeminiUsage }) {
  const alert = usage.capReached || usage.near || usage.anomaly || usage.batchFallback;
  const pctCost = usage.average7dBrl > 0 ? Math.round((usage.costBrl / usage.average7dBrl) * 100) : 0;
  const countdown = resetCountdown(usage.resetAt ?? usage.resumeAt);
  return (
    <div role="group" className="mt-4 border-t border-border-color pt-3 text-xs text-text-muted" aria-label="Consumo do Gemini hoje">
      <p className="flex flex-wrap items-center gap-1">
        {alert && <CircleAlert className="h-3.5 w-3.5 text-amber-700 dark:text-[#f2a65a]" aria-hidden="true" />}
        <span className="font-semibold text-text-primary">Consumo Gemini hoje</span>
        {usage.capReached && <span className="font-semibold text-rose-700 dark:text-rose-300">— limite diário atingido</span>}
      </p>
      <MetricRow label="Chamadas" used={formatCount(usage.calls)} limit={formatCount(usage.limits.calls)} pct={usage.pctCalls} />
      <MetricRow label="Tokens" used={compactTokens(usage.tokens)} limit={compactTokens(usage.limits.tokens)} pct={usage.pctTokens} />
      <p className="tabular-nums">
        Custo: ~{brl.format(usage.costBrl)}
        {usage.average7dBrl > 0 && ` (${pctCost}% da média de 7d, ${brl.format(usage.average7dBrl)})`}
      </p>
      <p className="mt-1">
        {countdown ? `Reset em ${countdown} (meia-noite do Pacífico)` : 'Reset à meia-noite do Pacífico'}
        {usage.capReached && ' · pipeline pausado até lá'}
        {!usage.autoEnrich && ' · enriquecimento automático desligado'}
        {usage.batchFallback && ' · Batch API falhou hoje (tier normal)'}
      </p>
    </div>
  );
}
