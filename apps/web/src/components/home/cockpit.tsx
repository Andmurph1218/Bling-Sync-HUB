'use client';

import React from 'react';
import Link from 'next/link';
import {
  AlertTriangle,
  BadgeDollarSign,
  CheckCircle2,
  CircleSlash,
  Clock3,
  Package,
  PackageMinus,
  PackagePlus,
  PencilLine,
  Warehouse,
  XCircle,
  type LucideIcon,
} from 'lucide-react';

/**
 * Peças da Visão Geral. Hierarquia: 1 KPI principal (saúde), 3 secundários,
 * faixa de Go-Live, diagnóstico (funil) + ações. Cada dado aparece uma vez só.
 */

export function formatCount(value: number): string {
  return value.toLocaleString('pt-BR');
}

export type HealthTone = 'good' | 'warn' | 'bad';

export function healthToneOf(percent: number): HealthTone {
  if (percent > 80) return 'good';
  if (percent >= 50) return 'warn';
  return 'bad';
}

export const TONE_BAR: Record<HealthTone, string> = {
  good: 'bg-emerald-600 dark:bg-[#3ecf74]',
  warn: 'bg-amber-500 dark:bg-[#f09a42]',
  bad: 'bg-rose-600 dark:bg-rose-500',
};

export const TONE_TEXT: Record<HealthTone, string> = {
  good: 'text-emerald-700 dark:text-[#52dc86]',
  warn: 'text-amber-700 dark:text-[#f2a65a]',
  bad: 'text-rose-700 dark:text-rose-300',
};

/**
 * Cartão-base da Home: raio 16px, padding 20px, título como heading de 14px.
 * `h-full` + flex-col: vizinhos na mesma linha do grid ficam com a mesma altura
 * e o `footer` gruda no fundo.
 */
export function DashCard({
  title,
  icon,
  action,
  footer,
  className = '',
  children,
}: {
  title: string;
  icon?: LucideIcon;
  action?: React.ReactNode;
  footer?: React.ReactNode;
  className?: string;
  children: React.ReactNode;
}) {
  const Icon = icon;
  return (
    <section className={`ui-card flex h-full flex-col ${className}`} aria-label={title}>
      <header className="flex items-center justify-between gap-3">
        <h2 className="flex items-center gap-2 text-sm font-semibold text-text-primary">
          {Icon && <Icon className="h-4 w-4 shrink-0 text-text-muted" aria-hidden />}
          {title}
        </h2>
        {action}
      </header>
      <div className="mt-4 flex flex-1 flex-col">{children}</div>
      {footer && (
        <div className="mt-4 border-t border-border-color/50 pt-3 text-xs text-text-muted dark:border-white/[0.07]">
          {footer}
        </div>
      )}
    </section>
  );
}

/** Barra de progresso fina, animada por scaleX (sem layout por quadro). */
export function ProgressBar({
  value,
  label,
  tone,
  size = 'sm',
  marker,
}: {
  value: number;
  label: string;
  tone: HealthTone | 'neutral';
  size?: 'sm' | 'lg';
  /** Marca de meta em % (ex.: 80). */
  marker?: number;
}) {
  const ratio = Math.max(0, Math.min(1, value / 100));
  const fill = tone === 'neutral' ? 'bg-text-primary/45 dark:bg-[#f5dbb6]/70' : TONE_BAR[tone];
  return (
    <div
      className={`relative overflow-hidden rounded-full bg-bg-base dark:bg-white/[0.07] ${size === 'lg' ? 'h-2.5' : 'h-1.5'}`}
      role="meter"
      aria-valuenow={Math.round(value)}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-label={label}
    >
      <div className={`ui-progress h-full w-full rounded-full ${fill}`} style={{ transform: `scaleX(${ratio})` }} />
      {marker !== undefined && (
        <span
          aria-hidden
          className="absolute inset-y-0 w-0.5 bg-text-primary/60"
          style={{ left: `${marker}%` }}
        />
      )}
    </div>
  );
}

export interface FunnelStage {
  key: string;
  label: string;
  value: number;
  href: string;
  /** Rótulo do que falta nesta etapa (ex.: "sem capa"). */
  missingLabel: string;
  description?: string;
}

/**
 * Funil de cobertura. Cada barra mede contra o catálogo ativo e usa cor
 * semântica pelo percentual (verde ≥80, âmbar ≥50, vermelho abaixo). O maior
 * vazamento vira uma linha discreta no rodapé, sem badge competindo com o dado.
 */
export function CoverageFunnel({ total, stages }: { total: number; stages: FunnelStage[] }) {
  const safeTotal = Math.max(total, 1);
  const worst = stages.reduce<{ stage: FunnelStage; missing: number } | null>((best, stage) => {
    const missing = Math.max(0, total - stage.value);
    return missing > (best?.missing ?? 0) ? { stage, missing } : best;
  }, null);

  return (
    <div className="flex flex-1 flex-col">
      <ol className="space-y-4">
        {stages.map((stage) => {
          const percent = Math.round((stage.value / safeTotal) * 100);
          const missing = Math.max(0, total - stage.value);
          return (
            <li key={stage.key}>
              <Link href={stage.href} className="group block rounded-lg">
                <div className="flex items-baseline justify-between gap-3">
                  <span className="text-sm text-text-primary group-hover:underline">{stage.label}</span>
                  <span className="flex items-baseline gap-2 tabular-nums">
                    <span className="text-sm font-semibold text-text-primary">{formatCount(stage.value)}</span>
                    <span className="w-10 text-right text-xs text-text-muted">{percent}%</span>
                  </span>
                </div>
                <div className="mt-2">
                  <ProgressBar value={percent} label={`${stage.label}: ${percent}%`} tone={healthToneOf(percent)} />
                </div>
                {missing > 0 && (
                  <p className="mt-1 text-xs text-text-muted">
                    {formatCount(missing)} {stage.missingLabel}
                  </p>
                )}
              </Link>
              {stage.description && <p className="mt-1 text-xs text-text-muted">{stage.description}</p>}
            </li>
          );
        })}
      </ol>
      {worst && worst.missing > 0 && (
        <p className="mt-auto pt-4 text-xs text-text-muted">
          Maior perda:{' '}
          <span className="font-semibold tabular-nums text-text-primary">
            {formatCount(worst.missing)} {worst.stage.missingLabel}
          </span>
          .{' '}
          <Link href={worst.stage.href} className="font-semibold text-text-primary underline underline-offset-2">
            Ver lista
          </Link>
        </p>
      )}
    </div>
  );
}

export interface ActivityView {
  label: string;
  icon: LucideIcon;
  iconClass: string;
}

const NEUTRAL_ICON = 'text-text-muted';

/** Ícone por tipo de evento: criação, edição, exclusão, estoque e preço. */
export function activityView(eventType: string, failed: boolean): ActivityView {
  const type = eventType.toLowerCase();
  const label = EVENT_LABEL[type] ?? eventType.replace(/[._/]/g, ' ');
  if (failed) return { label, icon: XCircle, iconClass: 'text-rose-600 dark:text-rose-400' };
  if (type.includes('price') || type.includes('preco')) {
    return { label, icon: BadgeDollarSign, iconClass: 'text-emerald-700 dark:text-[#52dc86]' };
  }
  if (type.includes('stock') || type.includes('estoque')) {
    return { label, icon: Warehouse, iconClass: 'text-sky-700 dark:text-[#6db2f2]' };
  }
  if (type.endsWith('created')) return { label, icon: PackagePlus, iconClass: 'text-emerald-700 dark:text-[#52dc86]' };
  if (type.endsWith('deleted')) return { label, icon: PackageMinus, iconClass: 'text-rose-600 dark:text-rose-400' };
  if (type.endsWith('updated')) return { label, icon: PencilLine, iconClass: 'text-accent-copper' };
  return { label, icon: Package, iconClass: NEUTRAL_ICON };
}

const EVENT_LABEL: Record<string, string> = {
  'product.created': 'Produto criado',
  'product.updated': 'Produto atualizado',
  'product.deleted': 'Produto removido',
  'stock.created': 'Estoque atualizado',
  'stock.updated': 'Estoque atualizado',
  'virtual_stock.updated': 'Estoque atualizado',
  'price.updated': 'Preço atualizado',
  'product/created': 'Produto criado',
  'product/updated': 'Produto atualizado',
  'product/deleted': 'Produto removido',
};

export interface ResultBadge {
  label: string;
  className: string;
  icon: LucideIcon;
  failed: boolean;
}

/** Verde sucesso, vermelho erro, âmbar aviso/fila, cinza ignorado sem mudança. */
export function resultBadge(status: string, reason: string | null): ResultBadge {
  const normalized = status.toLowerCase();
  const detail = (reason ?? '').toLowerCase();
  if (normalized === 'failed' || normalized === 'error' || normalized === 'erro') {
    return {
      label: 'Erro',
      icon: XCircle,
      failed: true,
      className: 'border-rose-500/40 bg-rose-500/10 text-rose-700 dark:text-rose-300',
    };
  }
  if (normalized === 'ignored' || detail.includes('identical') || detail.includes('idêntico')) {
    return {
      label: 'Sem alteração',
      icon: CircleSlash,
      failed: false,
      className: 'border-border-color bg-bg-base text-text-muted dark:border-white/10 dark:bg-white/[0.04]',
    };
  }
  if (normalized === 'processed' || normalized === 'processado' || normalized === 'completed') {
    return {
      label: 'Sucesso',
      icon: CheckCircle2,
      failed: false,
      className: 'border-emerald-600/30 bg-emerald-500/10 text-emerald-700 dark:border-[#3ecf74]/30 dark:bg-[#3ecf74]/12 dark:text-[#66e094]',
    };
  }
  if (normalized === 'received' || normalized === 'queued' || normalized === 'pending') {
    return {
      label: 'Na fila',
      icon: Clock3,
      failed: false,
      className: 'border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-200',
    };
  }
  return {
    label: 'Aviso',
    icon: AlertTriangle,
    failed: false,
    className: 'border-amber-500/40 bg-amber-500/10 text-amber-700 dark:text-amber-200',
  };
}
