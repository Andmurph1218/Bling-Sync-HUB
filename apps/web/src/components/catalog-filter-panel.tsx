'use client';

import { useState } from 'react';
import { ChevronDown, X } from 'lucide-react';
import { MountedOverlay } from './ui/overlay';

export type CatalogFilterValues = Record<string, string>;
interface Option { value: string; label: string; chip?: string }
interface Facet { key: string; label: string; multiple?: boolean; options: Option[] }
interface Group { title: string; facets: Facet[] }

const channelFacet = (channel: string, label: string): Facet => ({
  key: `link_${channel}`, label, multiple: true,
  options: [
    { value: 'linked', label: 'Vinculado', chip: `Vinculado ${label}` },
    { value: 'unlinked', label: 'Não vinculado', chip: `Não vinculado ${label}` },
    { value: 'attention', label: 'Vinculado com pendência', chip: `Vinculado com pendência ${label}` },
  ],
});
const creFacet = (channel: string, label: string): Facet => ({
  key: `cre_${channel}`, label, multiple: true,
  options: [
    { value: 'ready', label: 'Sem pendências CRE (≥80)', chip: `CRE ${label}: ≥80` },
    { value: 'blocked', label: 'Com pendências CRE (<80)', chip: `CRE ${label}: <80` },
    { value: 'unscored', label: 'Sem avaliação', chip: `CRE ${label}: Sem avaliação` },
  ],
});

export const CATALOG_FILTER_GROUPS: Group[] = [
  { title: 'Status do canal', facets: [channelFacet('nuvemshop', 'Nuvemshop'), channelFacet('mercadolivre', 'Mercado Livre'),
    { key: 'rejected', label: 'Envio', options: [{ value: 'true', label: 'Rejeitados' }, { value: 'false', label: 'Sem rejeição de envio' }] }] },
  { title: 'Completude HUB', facets: [{ key: 'hub_completeness', label: 'Checklist obrigatório', multiple: true, options: [
    { value: 'full', label: '100%', chip: 'Completude HUB: 100%' },
    { value: 'high', label: '80–99%', chip: 'Completude HUB: 80–99%' },
    { value: 'medium', label: '50–79%', chip: 'Completude HUB: 50–79%' },
    { value: 'low', label: '<50%', chip: 'Completude HUB: <50%' },
  ] }] },
  { title: 'Prontidão CRE', facets: [creFacet('nuvemshop', 'Nuvemshop'), creFacet('mercadolivre', 'Mercado Livre')] },
  { title: 'Qualidade dos dados', facets: [
    { key: 'has_image', label: 'Imagens', options: [{ value: 'false', label: 'Sem imagem' }, { value: 'true', label: 'Com imagem' }] },
    { key: 'has_ncm', label: 'NCM', options: [{ value: 'false', label: 'Sem NCM' }, { value: 'true', label: 'Com NCM preenchido' }] },
    { key: 'has_category', label: 'Categoria ERP', options: [{ value: 'false', label: 'Sem categoria' }, { value: 'true', label: 'Com categoria ERP' }] },
    { key: 'has_sku', label: 'SKU', options: [{ value: 'false', label: 'Sem SKU' }, { value: 'true', label: 'Com SKU' }] },
    { key: 'has_price', label: 'Preço', options: [{ value: 'false', label: 'Sem preço' }, { value: 'true', label: 'Com preço' }] },
  ] },
  { title: 'Integrações', facets: [
    { key: 'has_listing_mercadolivre', label: 'Mercado Livre', options: [{ value: 'true', label: 'Tem anúncio no ML' }, { value: 'false', label: 'Sem anúncio no ML' }] },
    { key: 'has_listing_nuvemshop', label: 'Nuvemshop', options: [{ value: 'true', label: 'Tem anúncio na Nuvemshop' }, { value: 'false', label: 'Sem anúncio na Nuvemshop' }] },
  ] },
];

export const CATALOG_FILTER_KEYS = ['q', 'sku', 'name', 'brand', 'pendencia', ...CATALOG_FILTER_GROUPS.flatMap(group => group.facets.map(facet => facet.key))];
export const CATALOG_ADVANCED_FILTER_KEYS = CATALOG_FILTER_KEYS.filter(key => key !== 'q');

export function removeCatalogFilterValue(values: CatalogFilterValues, key: string, value: string): string | null {
  const multiple = CATALOG_FILTER_GROUPS.some(group => group.facets.some(facet => facet.key === key && facet.multiple));
  return multiple ? values[key].split(',').filter(item => item !== value).join(',') || null : null;
}

export function readCatalogFilters(search: { get: (key: string) => string | null }): CatalogFilterValues {
  const values: CatalogFilterValues = {};
  for (const key of ['q', 'sku', 'name', 'brand', 'pendencia']) {
    const value = search.get(key)?.trim();
    if (value) values[key] = value;
  }
  for (const group of CATALOG_FILTER_GROUPS) {
    for (const facet of group.facets) {
      const allowed = facet.options.map(option => option.value);
      const selected = [...new Set((search.get(facet.key) ?? '').split(','))].filter(value => allowed.includes(value));
      if (selected.length) values[facet.key] = facet.multiple ? selected.join(',') : selected[0];
    }
  }
  if (search.get('status') === 'completude' && !values.hub_completeness) values.hub_completeness = 'high,medium,low';
  if (search.get('status') === 'rejeitados' && !values.rejected) values.rejected = 'true';
  return values;
}

export function catalogFilterChips(values: CatalogFilterValues): Array<{ key: string; value: string; label: string }> {
  const chips: Array<{ key: string; value: string; label: string }> = [];
  const textLabels: Record<string, string> = { q: 'Busca', sku: 'SKU', name: 'Nome', brand: 'Marca', pendencia: 'Pendência' };
  for (const [key, label] of Object.entries(textLabels)) {
    if (values[key]) chips.push({ key, value: values[key], label: `${label}: ${values[key]}` });
  }
  for (const group of CATALOG_FILTER_GROUPS) {
    for (const facet of group.facets) {
      for (const option of facet.options) {
        if (values[facet.key]?.split(',').includes(option.value)) chips.push({ key: facet.key, value: option.value, label: option.chip ?? option.label });
      }
    }
  }
  return chips;
}

export function CatalogFilterPanel({ values, onApply, onClose }: {
  values: CatalogFilterValues;
  onApply: (next: CatalogFilterValues) => void;
  onClose: () => void;
}) {
  const [draft, setDraft] = useState<CatalogFilterValues>(values);
  const toggle = (facet: Facet, value: string) => setDraft(current => {
    const next = { ...current };
    const selected = new Set((current[facet.key] ?? '').split(',').filter(Boolean));
    if (selected.has(value)) selected.delete(value);
    else {
      if (!facet.multiple) selected.clear();
      selected.add(value);
    }
    if (selected.size) next[facet.key] = [...selected].join(',');
    else delete next[facet.key];
    return next;
  });

  return (
    <MountedOverlay kind="drawer" label="Filtros avançados" onDismiss={onClose} className="flex h-dvh flex-col overflow-hidden">
      {(close) => (
        <>
          <header className="flex shrink-0 items-start justify-between gap-4 border-b border-border-color px-6 py-5">
            <div>
              <h2 className="text-lg font-semibold text-text-primary">Filtros avançados</h2>
              <p className="mt-1 max-w-prose text-sm text-text-muted">Cruze os critérios para encontrar gargalos no catálogo local.</p>
            </div>
            <button type="button" aria-label="Fechar filtros" onClick={close} className="rounded-lg p-2 text-text-muted hover:bg-bg-base focus-visible:outline focus-visible:outline-2 focus-visible:outline-accent-copper"><X className="h-4 w-4" aria-hidden="true" /></button>
          </header>
          <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-6 py-2">
            <details className="border-b border-border-color py-4">
              <summary className="cursor-pointer text-sm font-semibold text-text-primary">Identificação</summary>
              <div className="mt-4 space-y-3">
                {([['sku', 'SKU'], ['name', 'Nome'], ['brand', 'Marca']] as const).map(([key, label]) => (
                  <label key={key} className="block text-sm text-text-muted">{label}
                    <input value={draft[key] ?? ''} onChange={event => setDraft(current => ({ ...current, [key]: event.target.value }))} className="mt-1 w-full rounded-lg border border-border-color bg-bg-base px-3 py-2 text-sm text-text-primary" />
                  </label>
                ))}
              </div>
            </details>
            {CATALOG_FILTER_GROUPS.map(group => (
              <details key={group.title} className="group border-b border-border-color py-4">
                <summary className="flex cursor-pointer list-none items-center justify-between gap-3 text-sm font-semibold text-text-primary">
                  {group.title}<ChevronDown className="h-4 w-4 shrink-0 text-text-muted transition-transform group-open:rotate-180" aria-hidden="true" />
                </summary>
                <div className="mt-4 space-y-4">
                  {group.title === 'Prontidão CRE' && <p className="text-xs leading-relaxed text-text-muted">A nota mede qualidade, não autorização de publicação. Avaliações parciais aparecem como sem avaliação.</p>}
                  {group.title === 'Completude HUB' && <p className="text-xs leading-relaxed text-text-muted">O checklist é calculado na leitura. Sem avaliação é um estado do CRE, não do HUB.</p>}
                  {group.title === 'Qualidade dos dados' && <p className="text-xs leading-relaxed text-text-muted">Sem imagem significa nenhum registro de imagem, não apenas ausência de capa elegível. Sem NCM e categoria verificam campos vazios.</p>}
                  {group.facets.map(facet => (
                    <fieldset key={facet.key}>
                      <legend className="mb-2 text-xs font-medium text-text-muted">{facet.label}</legend>
                      <div className="space-y-1">
                        {facet.options.map(option => (
                          <label key={option.value} className="flex cursor-pointer items-center gap-3 rounded-lg px-2 py-2 text-sm text-text-primary hover:bg-bg-base">
                            <input type="checkbox" checked={(draft[facet.key] ?? '').split(',').includes(option.value)} onChange={() => toggle(facet, option.value)} className="h-4 w-4 shrink-0 accent-accent-copper" />
                            {option.label}
                          </label>
                        ))}
                      </div>
                    </fieldset>
                  ))}
                </div>
              </details>
            ))}
          </div>
          <footer className="flex shrink-0 items-center justify-between gap-3 border-t border-border-color bg-bg-surface px-6 py-4">
            <button type="button" onClick={() => setDraft({})} className="rounded-lg px-3 py-2 text-sm font-medium text-text-muted hover:text-text-primary">Limpar filtros</button>
            <button type="button" onClick={() => { onApply(draft); close(); }} className="rounded-lg bg-accent-copper px-4 py-2 text-sm font-semibold text-bg-base hover:opacity-90">Aplicar filtros</button>
          </footer>
        </>
      )}
    </MountedOverlay>
  );
}
