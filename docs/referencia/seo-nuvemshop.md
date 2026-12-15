# Referência: SEO direto na Nuvemshop (não implementado)

Investigação de 14/12/2026, guardada como referência. **Decisão do operador: o SEO não vai para a Nuvemshop.** Use este documento só se essa decisão mudar.

## Campos aceitos pelo produto (API 2025-03)

| Campo | Formato | Limite |
| --- | --- | --- |
| `seo_title` | string | 70 caracteres |
| `seo_description` | string | 320 caracteres |
| `tags` | string única, termos separados por vírgula | — |
| `handle` | objeto por idioma, ex.: `{ "pt": "master-ball" }` — é a URL do produto | — |

Não existem `meta_description` nem `slug` com esses nomes.

## Mapeamento que seria usado

| HUB | Nuvemshop |
| --- | --- |
| `master_products.meta_description` (120–155 caracteres) | `seo_description` |
| `master_products.keywords` (`text[]`) | `tags`, juntando com `", "` |
| `master_products.seo_slug` | `handle.pt` |
| nome padronizado, cortado em 70 caracteres | `seo_title` |

## Endpoints

- `POST /products` aceita os quatro campos na criação; bastaria incluí-los em `buildNuvemshopPayload` (`connectors/nuvemshop/nuvemshop-publish.ts`).
- `PUT /products/{id}` altera só os campos enviados. Exceção: `categories` vazio remove a categoria.
- O HUB não tem hoje atualização de conteúdo de anúncio existente na Nuvemshop: o passo `product` do APE só monta um descritor, e o único PATCH real é o de medidas da variante.

## Riscos

- O `PUT` sobrescreve SEO editado à mão no painel da Nuvemshop.
- Mudar `handle` de produto publicado muda a URL e pode quebrar links e posicionamento.
- Não se sabe se a integração Multiloja do Bling regrava esses campos; testar em 1 produto antes.

Regra que seria proposta: na criação, enviar tudo; em anúncio existente, preencher `seo_title`/`seo_description`/`tags` só quando vazios (ler antes com GET) e nunca alterar `handle` de produto publicado.
