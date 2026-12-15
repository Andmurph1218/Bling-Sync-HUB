# Arquitetura reversa: o que o Bling aceita e o que fica no HUB

O HUB lê do Bling e escreve de volta só o que a API v3 aceita. Este documento registra, campo a campo, onde cada dado vive. Fonte: OpenAPI oficial (`https://developer.bling.com.br/build/assets/openapi-BRiQYaue.json`, versão 3.0), conferido com leituras reais em 14/12/2026.

## Cadastro do produto (`PATCH /produtos/{id}`)

| Dado do HUB | Campo no Bling | Observação |
| --- | --- | --- |
| Nome padronizado | `nome` | Aplicado |
| Descrição | `descricaoComplementar` | O sync lê o mesmo campo |
| NCM | `tributacao.ncm` | Aplicado |
| Marca | `marca` | Aplicado |
| Peso (g no HUB) | `pesoLiquido` (kg) | Espelho local em kg |
| Dimensões (mm no HUB) | `dimensoes` (cm) | Espelho local em cm |
| EAN | `gtin` | Só 8/12/13/14 dígitos |

O PATCH nunca envia `variacoes`, `preco` nem `estoque`. Cadastro com formato quebrado é recusado localmente, sem chamar o ERP: `V` sem variações e `E` sem componentes. A lista para correção no Bling sai em `GET /api/admin/catalog/broken-format-products.csv`.

## SEO

**SEO vive no HUB (PIM). Vai para a Nuvemshop no publish (criação) e em update de campos vazios (anúncio existente). Bling não recebe SEO (API não tem). Mercado Livre não tem campo de SEO. `handle` nunca é alterado em anúncio publicado.**

| HUB (`master_products`) | Nuvemshop (API 2025-03) | Quando |
| --- | --- | --- |
| nome padronizado, cortado em 70 caracteres | `seo_title` | criação; em anúncio existente só se vazio lá |
| `meta_description` (máx. 320) | `seo_description` | criação; em anúncio existente só se vazio lá |
| `keywords` juntadas com `", "` | `tags` | criação; em anúncio existente só se vazio lá |
| `seo_slug` | `handle.pt` | **só na criação** |

- Criação: `buildNuvemshopDraft` monta `draft.seo` e `buildNuvemshopProductBody` envia os 4 campos no `POST /products`. Sem SEO aprovado no HUB, os campos são omitidos (nunca `null`).
- Anúncio existente: `pushSeoToNuvemshop` faz `GET /products/{id}`, envia no `PUT` parcial só os campos vazios na Nuvemshop e mantém o que o operador preencheu. Sem campo vazio, não há `PUT` (item `skipped`). Rodar de novo não muda nada.
- Em massa: `POST /api/admin/ai/resend-seo-nuvemshop` (admin, exige `productIds` ou `limit`) enfileira na `seo-nuvemshop-queue` (1 job/s, pela fila serializada da Nuvemshop). Progresso em `GET /api/admin/ai/seo-push-status` com `total`, `processed`, `sent`, `skipped`, `failed`.

Por que não o Bling: o OpenAPI v3 não tem nenhum campo de SEO (`seo`, `meta`, `slug`, `tituloSeo`, `metaTags`, palavras-chave) em nenhum endpoint, nem em `/produtos/lojas`; o SEO da Bling Loja Virtual só é editável pela interface, e esta conta não tem esse canal (`GET /canais-venda`, 14/12/2026).
