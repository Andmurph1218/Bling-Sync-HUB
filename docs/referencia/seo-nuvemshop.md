# SEO na Nuvemshop

SEO é dado de conteúdo do HUB (PIM). É enviado ao marketplace **somente** quando o operador publica o produto. Não existe push em massa de SEO nem atualização de SEO de anúncio existente fora do fluxo de publicação. O Bling não recebe SEO (API v3 não tem os campos). O Mercado Livre não tem campo de SEO. O único destino real é a Nuvemshop, na criação (POST /products).

Implementado só na criação do anúncio: `buildNuvemshopDraft` → `buildNuvemshopProductBody` (`connectors/nuvemshop/`). Comportamento atual em `docs/arquitetura-reversa.md`.

## Campos aceitos pelo produto (API 2025-03)

| Campo | Formato real | Limite |
| --- | --- | --- |
| `seo_title` | objeto por idioma, ex.: `{ "pt": "…" }` | 70 caracteres |
| `seo_description` | objeto por idioma | 320 caracteres |
| `tags` | string única, termos separados por vírgula (a loja grava em ordem alfabética) | — |
| `handle` | objeto por idioma, ex.: `{ "pt": "master-ball" }` — é a URL do produto | — |

Não existem `meta_description` nem `slug` com esses nomes. A documentação da Nuvemshop mostra `seo_title`/`seo_description` como string, mas a leitura real devolve objeto por idioma.

## Mapeamento usado na publicação

| HUB | Nuvemshop |
| --- | --- |
| nome padronizado, cortado em 70 caracteres | `seo_title` |
| `master_products.meta_description` (120–155 caracteres) | `seo_description` |
| `master_products.keywords` (`text[]`) | `tags`, juntando com `", "` |
| `master_products.seo_slug` | `handle.pt` |

Sem SEO aprovado no HUB, os campos são omitidos do `POST /products` (nunca `null`).

## Histórico

Em 14 e 15/12/2026 foi testado o envio de SEO a anúncios já existentes (preview, modo seguro com detecção do modelo automático "| JHSHOPPING", backup e rollback). Por decisão do operador, esse fluxo foi removido: só um anúncio chegou a ser alterado (`MLB1600959324`) e o SEO anterior dele foi restaurado. A tabela `seo_overwrite_log` guarda esse registro.
