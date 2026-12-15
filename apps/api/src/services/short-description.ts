import sanitizeHtml from 'sanitize-html';

/**
 * `descricaoCurta` do Bling: texto puro e conciso. A integração nativa do Bling
 * com a Nuvemshop usa a curta como descrição principal (a complementar só entra
 * se a curta estiver vazia), e Shopee/Americanas exigem a curta preenchida.
 * Limite de 500 caracteres: seguro para os marketplaces (Shopee > 15,
 * Amazon ≤ 2.000, Americanas ≤ 3.999).
 */
export const SHORT_DESCRIPTION_MAX = 500;
const SHORT_DESCRIPTION_MIN = 20;

const ENTITIES: Record<string, string> = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&nbsp;': ' ' };

function toText(html: string): string {
  return sanitizeHtml(html, { allowedTags: [], allowedAttributes: {} })
    .replace(/&(amp|lt|gt|quot|#39|nbsp);/g, (entity) => ENTITIES[entity] ?? entity)
    .replace(/\s+/g, ' ')
    .trim();
}

/** Corta no fim de frase (ou de palavra) antes do limite, sem deixar palavra pela metade. */
function clip(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(0, max);
  const sentence = Math.max(cut.lastIndexOf('. '), cut.lastIndexOf('! '), cut.lastIndexOf('? '));
  if (sentence > max * 0.5) return cut.slice(0, sentence + 1).trim();
  const space = cut.lastIndexOf(' ');
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).trim().replace(/[,;:]$/, '')}…`;
}

/**
 * Deriva a descrição curta da descrição rica (HTML) já gerada/aprovada: o
 * parágrafo de abertura — que o prompt pede como "nome + principais
 * características" — e, se ficar curto, os primeiros itens da lista. Sem chamada
 * extra à IA: o texto curto é um recorte do que o operador revisa.
 */
export function deriveShortDescription(html: string | null | undefined, productName?: string | null): string | null {
  const source = html?.trim() ?? '';
  const name = productName?.replace(/\s+/g, ' ').trim() ?? '';
  // Sem descrição rica não há curta: só o nome na descricaoCurta não descreve o produto.
  if (!source) return null;

  const firstParagraph = source.match(/<p[^>]*>([\s\S]*?)<\/p>/i)?.[1];
  let text = toText(firstParagraph ?? source);
  if (text.length < 120) {
    const items = [...source.matchAll(/<li[^>]*>([\s\S]*?)<\/li>/gi)].slice(0, 4).map((match) => toText(match[1] ?? '')).filter(Boolean);
    if (items.length > 0) text = `${text}${text && !/[.!?]$/.test(text) ? '.' : ''} ${items.join('; ')}.`.trim();
  }
  if (text.length < SHORT_DESCRIPTION_MIN && name) text = `${name}. ${text}`.trim();
  if (text.length < SHORT_DESCRIPTION_MIN) return null;
  return clip(text, SHORT_DESCRIPTION_MAX);
}
