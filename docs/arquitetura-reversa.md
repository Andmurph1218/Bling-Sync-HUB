# Arquitetura reversa: o que o Bling aceita e o que fica no HUB

O HUB lê do Bling e escreve de volta só o que a API v3 aceita. Este documento registra, campo a campo, onde cada dado vive. Fonte: OpenAPI oficial (`https://developer.bling.com.br/build/assets/openapi-BRiQYaue.json`, versão 3.0), conferido com leituras reais em 14/12/2026.

## Cadastro do produto (`PATCH /produtos/{id}`)

| Dado do HUB | Campo no Bling | Observação |
| --- | --- | --- |
| Nome padronizado | `nome` | Aplicado |
| Descrição rica (HTML) | `descricaoComplementar` | O sync lê o mesmo campo |
| Descrição curta (texto puro, até 500) | `descricaoCurta` | Só quando o produto não tem curta; nunca sobrescreve. A integração nativa Bling → Nuvemshop usa a curta como descrição principal, e Shopee/Americanas exigem a curta |
| NCM | `tributacao.ncm` | Aplicado |
| Marca | `marca` | Aplicado |
| Peso (g no HUB) | `pesoLiquido` (kg) | Espelho local em kg |
| Dimensões (mm no HUB) | `dimensoes` (cm) | Espelho local em cm |
| EAN | `gtin` | Só 8/12/13/14 dígitos |

O PATCH nunca envia `variacoes`, `preco` nem `estoque`. Cadastro com formato quebrado é recusado localmente, sem chamar o ERP: `V` sem variações e `E` sem componentes. A lista para correção no Bling sai em `GET /api/admin/catalog/broken-format-products.csv`.

## SEO

SEO é dado de conteúdo do HUB (PIM). É enviado ao marketplace **somente** quando o operador publica o produto. Não existe push em massa de SEO nem atualização de SEO de anúncio existente fora do fluxo de publicação. O Bling não recebe SEO (API v3 não tem os campos). O Mercado Livre não tem campo de SEO. O único destino real é a Nuvemshop, na criação (POST /products).

| HUB (`master_products`) | Nuvemshop (API 2025-03, `POST /products`) |
| --- | --- |
| nome padronizado, cortado em 70 caracteres | `seo_title` (`{ pt }`) |
| `meta_description` (máx. 320) | `seo_description` (`{ pt }`) |
| `keywords` juntadas com `", "` | `tags` |
| `seo_slug` | `handle.pt` |

- `buildNuvemshopDraft` monta `draft.seo` e `buildNuvemshopProductBody` envia os 4 campos no `POST /products` da publicação. Sem SEO aprovado no HUB, os campos são omitidos (nunca `null`). Teste: `publish-queue.test.ts` (publicação real pela fila, com o corpo do POST conferido).
- Anúncio que já existe na Nuvemshop não recebe SEO do HUB. O SEO aprovado continua guardado no HUB.
- Histórico: em 15/12/2026 houve um teste de envio a anúncio existente (1 produto, `MLB1600959324`); o SEO anterior foi restaurado e o código de envio em massa foi removido. `seo_overwrite_log` guarda esse registro.

Por que não o Bling: o OpenAPI v3 não tem nenhum campo de SEO (`seo`, `meta`, `slug`, `tituloSeo`, `metaTags`, palavras-chave) em nenhum endpoint, nem em `/produtos/lojas`; o SEO da Bling Loja Virtual só é editável pela interface, e esta conta não tem esse canal (`GET /canais-venda`, 14/12/2026).
