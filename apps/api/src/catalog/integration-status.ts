import { CatalogChannel, ChecklistResult } from './completeness.js';

export type IntegrationVisual = 'connected' | 'pending' | 'blocked' | 'absent' | 'attention';

/** Vínculo do HUB, sugestão de reconciliação ou status legado de platform_links. */
export function isChannelLinked(status: string | null | undefined): boolean {
  const value = (status ?? '').trim().toLowerCase();
  return value === 'linked' || value === 'vinculado' || value === 'sugerido';
}

export interface ChannelBlocker {
  code: string;
  title: string;
  fixHref: string;
  where: 'erp' | 'hub';
  /** Item do checklist que impede o envio. Aviso (false) não bloqueia. */
  blocks: boolean;
}

export interface ChannelIntegrationView {
  platform: CatalogChannel;
  visual: IntegrationVisual;
  label: string;
  tooltip: string;
  percent: number;
  ready: boolean;
  blockers: ChannelBlocker[];
}

export interface ChannelReadinessRow {
  score_ns: number | null;
  score_ml: number | null;
  publishable_ns: boolean | null;
  publishable_ml: boolean | null;
  calculated_at: Date | string | null;
  blockers: unknown;
  top_improvements: unknown;
}

export interface ChannelReadinessView {
  score: number | null;
  calculatedAt: string | null;
  variantsTotal: number;
  variantsScored: number;
  canCreate: boolean | null;
  blockers: Array<{ code: string; title: string }>;
  improvements: Array<{ channel: CatalogChannel; code: string; description: string; potentialGain: number }>;
}

const CRE_BLOCKER_TITLE: Record<string, string> = {
  ncm_invalid_or_risk: 'NCM inválido ou com risco fiscal',
  ean_invalid_or_risk: 'EAN inválido ou com risco fiscal',
  price_zero_or_negative: 'Preço precisa ser maior que zero',
  ns_category_not_mapped: 'Categoria sem vínculo com a Nuvemshop',
  ml_category_not_verified: 'Categoria do Mercado Livre não verificada',
  score_ml_below_50: 'Prontidão CRE Mercado Livre abaixo do mínimo de 50%',
  score_ns_below_45: 'Prontidão CRE Nuvemshop abaixo do mínimo de 45%',
};

export function describeChannelReadiness(rows: readonly ChannelReadinessRow[], platform: CatalogChannel): ChannelReadinessView {
  const scoreKey = platform === 'nuvemshop' ? 'score_ns' : 'score_ml';
  const publishableKey = platform === 'nuvemshop' ? 'publishable_ns' : 'publishable_ml';
  const scored = rows.filter((row) => typeof row[scoreKey] === 'number' && Number.isFinite(row[scoreKey]) && row[scoreKey]! >= 0 && row[scoreKey]! <= 100);
  const complete = rows.length > 0 && scored.length === rows.length;
  const codes = new Set<string>();
  const improvements = new Map<string, ChannelReadinessView['improvements'][number]>();
  for (const row of scored) {
    for (const code of Array.isArray(row.blockers) ? row.blockers : []) {
      if (typeof code !== 'string') continue;
      if ((code.startsWith('ml_') || code.startsWith('score_ml_')) && platform !== 'mercadolivre') continue;
      if ((code.startsWith('ns_') || code.startsWith('score_ns_')) && platform !== 'nuvemshop') continue;
      codes.add(code);
    }
    for (const item of Array.isArray(row.top_improvements) ? row.top_improvements : []) {
      if (!item || item.channel !== platform || typeof item.code !== 'string' || typeof item.description !== 'string') continue;
      improvements.set(`${item.code}:${item.description}`, {
        channel: platform, code: item.code, description: item.description,
        potentialGain: typeof item.potentialGain === 'number' ? item.potentialGain : 0,
      });
    }
  }
  const dates = scored.map((row) => row.calculated_at ? new Date(row.calculated_at).getTime() : NaN).filter(Number.isFinite);
  return {
    score: complete ? Math.min(...scored.map((row) => row[scoreKey]!)) : null,
    calculatedAt: dates.length ? new Date(Math.min(...dates)).toISOString() : null,
    variantsTotal: rows.length,
    variantsScored: scored.length,
    canCreate: complete ? scored.every((row) => row[publishableKey] === true) && codes.size === 0 : null,
    blockers: [...codes].map((code) => ({ code, title: CRE_BLOCKER_TITLE[code] ?? 'Pendência registrada pelo CRE; recalcule para atualizar o diagnóstico' })),
    improvements: [...improvements.values()],
  };
}

const LABEL: Record<IntegrationVisual, string> = {
  connected: 'Conectado',
  pending: 'Pendente',
  blocked: 'Bloqueado',
  absent: 'Não integrado',
  attention: 'Vinculado com Pendência',
};

function bottleneckTitle(code: string, fallback: string, percent: number): string {
  if (code === 'ncm') return 'Falta preencher NCM no ERP';
  if (code === 'cover') return `Falta imagem com fundo branco (completude ${percent}%)`;
  if (code === 'hub_category') return 'Falta vincular categoria no HUB';
  // Categoria do canal é outro passo (mapa em /atributos); sem título próprio, a
  // ficha repetia a mesma frase duas vezes.
  if (code === 'channel_category') return 'Categoria do canal não mapeada';
  if (code === 'ean') return 'Aguardando aprovação de EAN';
  if (code === 'sku') return 'Sem SKU no ERP';
  return fallback;
}

function fixPlace(code: string): 'erp' | 'hub' {
  return code === 'sku' || code === 'ncm' || code === 'price' ? 'erp' : 'hub';
}

/**
 * Semáforo de um canal a partir do checklist já calculado e do vínculo.
 * Não consulta o banco: a listagem junta os dados numa única leitura.
 */
export function describeChannelIntegration(input: {
  platform: CatalogChannel;
  linkStatus: string | null;
  sendRequested: boolean;
  checklist: ChecklistResult;
  readinessScore?: number | null;
}): ChannelIntegrationView {
  const failing = input.checklist.items.filter((item) => !item.ok);
  // Um título por pendência: códigos diferentes que explicam a mesma coisa não
  // aparecem duas vezes na ficha.
  const seenTitles = new Set<string>();
  const blockers = failing
    .map((item) => ({
      code: item.code,
      title: bottleneckTitle(item.code, item.title, input.checklist.percent),
      fixHref: item.fixHref,
      where: fixPlace(item.code),
      blocks: item.blocks,
    }))
    .filter((blocker) => {
      if (seenTitles.has(blocker.title)) return false;
      seenTitles.add(blocker.title);
      return true;
    });
  const critical = blockers.filter((item) => item.code === 'sku' || item.code === 'ncm');
  const linked = isChannelLinked(input.linkStatus);
  const ncmBlocked = failing.some((item) => item.code === 'ncm' || item.code === 'ncm_approval');
  const creIncomplete = input.readinessScore !== null && input.readinessScore !== undefined && input.readinessScore < 80;
  const incomplete = failing.length > 0 || creIncomplete;

  let visual: IntegrationVisual;
  if (linked && incomplete) visual = 'attention';
  else if (linked) visual = 'connected';
  else if (critical.length > 0) visual = 'blocked';
  else if (failing.length > 0) visual = 'pending';
  else if (!input.sendRequested) visual = 'absent';
  else visual = 'pending';

  const tooltip = visual === 'attention' && creIncomplete && failing.length === 0
    ? `Vinculado com pendências de canal. Prontidão CRE ${input.platform === 'nuvemshop' ? 'Nuvemshop' : 'Mercado Livre'}: ${input.readinessScore}%.`
    : visual === 'attention'
    ? ncmBlocked
      ? 'Integrado ao canal, com pendência fiscal de NCM.'
      : `Integrado ao canal, com completude em ${input.checklist.percent}%.`
    : linked
    ? input.checklist.ready
      ? 'Vinculado e apto para o canal'
      : 'Vinculado ao canal'
    : visual === 'absent'
      ? 'Não integrado. Nenhum envio foi solicitado.'
      : blockers[0]?.title ?? 'Envio solicitado. Aguardando o canal.';

  return {
    platform: input.platform,
    visual,
    label: LABEL[visual],
    tooltip,
    percent: input.checklist.percent,
    ready: linked ? input.checklist.ready : visual === 'connected',
    blockers,
  };
}
