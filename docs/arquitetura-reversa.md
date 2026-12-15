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

**Destino definido pelo operador: Bling Loja Virtual.** O HUB não envia SEO a marketplaces (Nuvemshop, Mercado Livre) diretamente.

**Estado em 14/12/2026: a API v3 não expõe o SEO da Bling Loja Virtual.**

- O OpenAPI não tem nenhuma ocorrência de `seo`, `meta`, `slug`, `tituloSeo`, `metaTags` ou palavras-chave, em nenhum endpoint nem schema.
- `/produtos/lojas` (vínculo produto × loja) aceita só `codigo`, `preco`, `precoPromocional`, `produto.id`, `loja.id`, `fornecedorLoja`, `marcaLoja` e `categoriasProdutos`. A leitura real devolve as mesmas chaves.
- No Bling, o SEO do produto da Loja Virtual (Meta título, Meta descrição, Meta palavras-chave; a URL é gerada automaticamente) é editado pela interface em Vendas > Loja Virtual > Produtos, segundo a ajuda oficial (artigo 42080372040727).
- `GET /canais-venda` desta conta lista Mercado Livre (3), Nuvemshop, Mercado Shops, Amazon, Shopee e Loja Física. **Não há canal Bling Loja Virtual cadastrado.**

Até a API expor esses campos e a Loja Virtual existir na conta, tags, meta description e slug ficam só no HUB (`master_products.keywords`, `meta_description`, `seo_slug`). Nenhum código envia SEO ao Bling nem aos canais.

A investigação de SEO direto na Nuvemshop está em `docs/referencia/seo-nuvemshop.md`, só como referência.
