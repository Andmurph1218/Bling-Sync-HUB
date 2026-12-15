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

**SEO vive no HUB (PIM) e vai para a Nuvemshop. Bling não recebe SEO (a API não tem). Mercado Livre não tem campo de SEO. `handle` nunca é alterado em anúncio publicado.**

**O HUB sobrescreve SEO da Nuvemshop apenas quando o SEO atual segue o padrão do modelo automático. Edições manuais são preservadas. Backup em `seo_overwrite_log` permite rollback.**

| HUB (`master_products`) | Nuvemshop (API 2025-03) | Quando |
| --- | --- | --- |
| nome padronizado, cortado em 70 caracteres | `seo_title` (`{ pt }`) | criação; em anúncio existente se for modelo ou vazio |
| `meta_description` (máx. 320) | `seo_description` (`{ pt }`) | criação; em anúncio existente se for modelo ou vazio |
| `keywords` juntadas com `", "` | `tags` | criação; em anúncio existente se for modelo ou vazio |
| `seo_slug` | `handle.pt` | **só na criação** |

### Padrão do modelo automático (`isTemplateSeo`)

Só é modelo quando os três campos batem ao mesmo tempo, como confirmado nos anúncios reais em 14/12/2026:

1. `seo_title` termina em `| JHSHOPPING` (com ou sem espaço antes da barra) e começa com `<CÓDIGO> - `;
2. `seo_description` começa com `Compre ` e contém `código <CÓDIGO>`;
3. `tags` só tem termos minúsculos sem espaço e um deles é o `<CÓDIGO>`.

O `<CÓDIGO>` é o prefixo do título, não o SKU do HUB: nos dados reais eles são diferentes (ex.: título `4CINZA - …`, SKU `1000798434725471`), por isso o critério de tags compara com o código do título. Qualquer desvio em qualquer campo = edição manual, preservada. Campo vazio nunca é modelo: é preenchido, e só ele.

### Fluxo

- Criação: `buildNuvemshopDraft` monta `draft.seo` e `buildNuvemshopProductBody` envia os 4 campos no `POST /products`. Sem SEO aprovado no HUB, os campos são omitidos (nunca `null`).
- Anúncio existente (`pushSeoToNuvemshop`, modo seguro): `GET /products/{id}` → modelo: substitui os campos que o HUB tem; vazio: preenche só o vazio; manual: nada. Grava o valor anterior em `seo_overwrite_log` antes do `PUT`. Sem mudança, não há `PUT`. Rodar de novo não muda nada.
- Preview: `GET /api/admin/ai/seo-push-preview?limit=N` (até 200) lê os anúncios e classifica em `will_overwrite`, `will_fill`, `will_preserve`, `will_skip`, sem gravar. Gasta 1 leitura de cota da Nuvemshop por anúncio, nenhuma do Bling.
- Em massa: `POST /api/admin/ai/resend-seo-nuvemshop` (`mode: 'safe'`, exige `productIds` ou `limit`) cria o lote e alimenta a `seo-nuvemshop-queue` em blocos de 100 (1 job/s pela fila serializada da Nuvemshop). `POST /api/admin/ai/seo-push-pause?batchId=` para de alimentar (os já enfileirados terminam); `seo-push-resume` retoma. Progresso em `GET /api/admin/ai/seo-push-status`.
- Rollback: `POST /api/admin/ai/seo-rollback?batchId=` devolve os valores de `seo_overwrite_log`, mas só onde a Nuvemshop ainda tem o valor que o HUB gravou; campo editado depois do envio não é tocado.
- Tela: aba SEO da Aprovação IA, card "Envio de SEO para a Nuvemshop" (preview, executar, pausar/retomar, desfazer).

Por que não o Bling: o OpenAPI v3 não tem nenhum campo de SEO (`seo`, `meta`, `slug`, `tituloSeo`, `metaTags`, palavras-chave) em nenhum endpoint, nem em `/produtos/lojas`; o SEO da Bling Loja Virtual só é editável pela interface, e esta conta não tem esse canal (`GET /canais-venda`, 14/12/2026).
