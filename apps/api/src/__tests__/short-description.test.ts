import { describe, expect, it } from 'vitest';
import { deriveShortDescription, SHORT_DESCRIPTION_MAX } from '../services/short-description.js';

describe('deriveShortDescription — descricaoCurta em texto puro', () => {
  it('usa o parágrafo de abertura da descrição rica, sem HTML e com entidades decodificadas', () => {
    const html =
      '<p>O <strong>Disjuntor Motor GV2ME04</strong> protege motores de 0,40 a 0,63 A contra sobrecarga &amp; curto-circuito, com ajuste fino e reset manual.</p>' +
      '<ul><li>Faixa 0,40-0,63 A</li><li>Montagem em trilho DIN</li></ul><p>Compre já.</p>';
    expect(deriveShortDescription(html, 'Disjuntor Motor GV2ME04')).toBe(
      'O Disjuntor Motor GV2ME04 protege motores de 0,40 a 0,63 A contra sobrecarga & curto-circuito, com ajuste fino e reset manual.'
    );
  });

  it('abertura curta ganha os primeiros itens da lista', () => {
    expect(deriveShortDescription('<p>Tomada Schuko 16A</p><ul><li>Sobrepor</li><li>Steck</li></ul>', 'Tomada')).toBe(
      'Tomada Schuko 16A. Sobrepor; Steck.'
    );
  });

  it('nunca passa de 500 caracteres e corta em fim de frase', () => {
    const sentence = 'Componente de automação industrial com garantia e envio imediato para todo o Brasil. ';
    const short = deriveShortDescription(`<p>${sentence.repeat(12)}</p>`, 'Produto')!;
    expect(short.length).toBeLessThanOrEqual(SHORT_DESCRIPTION_MAX);
    expect(short.endsWith('.')).toBe(true);
    expect(short).not.toContain('<');
  });

  it('texto curto demais recebe o nome; sem descrição rica não há curta (nunca só o nome)', () => {
    expect(deriveShortDescription('<p>Ok</p>', 'Protetor Contra Surtos DPS 150V')).toBe('Protetor Contra Surtos DPS 150V. Ok');
    expect(deriveShortDescription(null, 'Protetor Contra Surtos DPS 150V')).toBeNull();
    expect(deriveShortDescription('   ', 'Protetor Contra Surtos DPS 150V')).toBeNull();
  });
});
