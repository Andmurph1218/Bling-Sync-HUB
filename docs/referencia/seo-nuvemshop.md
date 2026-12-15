# SEO na Nuvemshop — implementado

Investigação de 14/12/2026, **implementada** na mesma data (decisão do operador: o SEO vive no HUB e vai para a Nuvemshop). Comportamento atual em `docs/arquitetura-reversa.md`; código em `connectors/nuvemshop/nuvemshop-seo.ts` e `queues/seo-nuvemshop-worker.ts`.

## Campos aceitos pelo produto (API 2025-03)

| Campo | Formato | Limite |
| --- | --- | --- |
| `seo_title` | string | 70 caracteres |
| `seo_description` | string | 320 caracteres |
| `tags` | string única, termos separados por vírgula | — |
| `handle` | objeto por idioma, ex.: `{ "pt": "master-ball" }` — é a URL do produto | — |

Não existem `meta_description` nem `slug` com esses nomes.

## Mapeamento

| HUB | Nuvemshop |
| --- | --- |
| `master_products.meta_description` (120–155 caracteres) | `seo_description` |
| `master_products.keywords` (`text[]`) | `tags`, juntando com `", "` |
| `master_products.seo_slug` | `handle.pt` |
| nome padronizado, cortado em 70 caracteres | `seo_title` |

## Endpoints

- `POST /products` aceita os quatro campos na criação; `buildNuvemshopProductBody` os inclui.
- `PUT /products/{id}` altera só os campos enviados. Exceção: `categories` vazio remove a categoria.
- Anúncio existente: `pushSeoToNuvemshop` (GET + PUT parcial só dos campos vazios).

## Riscos

- O `PUT` sobrescreve SEO editado à mão no painel da Nuvemshop.
- Mudar `handle` de produto publicado muda a URL e pode quebrar links e posicionamento.
- Não se sabe se a integração Multiloja do Bling regrava esses campos; testar em 1 produto antes.

Regra implementada (Opção 2 do operador): na criação, enviar tudo; em anúncio existente, substituir só o SEO do modelo automático, preencher vazio, preservar edição manual, nunca alterar `handle`, com backup e rollback. Detalhes em `docs/arquitetura-reversa.md`.

Observação dos dados reais: `seo_title`, `seo_description` e `handle` vêm como objeto por idioma (`{ "pt": … }`), não como string do exemplo da documentação.
