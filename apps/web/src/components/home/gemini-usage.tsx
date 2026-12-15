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

/** Consumo do Gemini hoje contra o hard cap. Fica dentro do card de IA da Home. */
export function GeminiUsageLine({ usage }: { usage: GeminiUsage }) {
  const alert = usage.capReached || usage.near || usage.anomaly || usage.batchFallback;
  const pct = Math.min(100, Math.max(usage.pctCalls, usage.pctTokens));
  return (
    <div role="group" className="mt-4 border-t border-border-color pt-3 text-xs text-text-muted" aria-label="Consumo do Gemini hoje">
      <p className="flex flex-wrap items-center gap-1">
        {alert && <CircleAlert className="h-3.5 w-3.5 text-amber-700 dark:text-[#f2a65a]" aria-hidden="true" />}
        <span className="font-semibold text-text-primary">Consumo Gemini hoje:</span>
        <span className="tabular-nums">
          {formatCount(usage.calls)} chamadas · {compactTokens(usage.tokens)} tokens · ~{brl.format(usage.costBrl)}
        </span>
      </p>
      <p className="mt-1 tabular-nums">
        Limite: {formatCount(usage.limits.calls)} chamadas / {compactTokens(usage.limits.tokens)} tokens ({pct}%)
        {usage.capReached && ' · pausado até a meia-noite (Pacífico)'}
        {!usage.autoEnrich && ' · enriquecimento automático desligado'}
        {usage.batchFallback && ' · Batch API falhou hoje (tier normal)'}
      </p>
    </div>
  );
}
