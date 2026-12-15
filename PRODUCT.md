# Product

<!-- impeccable:product-schema 1 -->

## Platform

web

## Users

Operação interna da JH Shopping: operadores e gestores de catálogo, revisor fiscal e administradores. Trabalham com dezenas de milhares de SKUs vindos do próprio Bling e precisam saber, a cada sessão, onde o catálogo perde vendas e qual a próxima ação. Papéis no app: viewer, operator, fiscal reviewer e admin. Ações que escrevem fora do HUB (ERP, canais, piloto) são de admin.

Hoje não há clientes externos. Vender o HUB para outros lojistas Bling é direção planejada (ver Capabilities and Constraints).

## Product Purpose

O JH Sync Hub fica entre o ERP (Bling) e os canais de venda. Ele lê o catálogo, preço e estoque do Bling, mede a prontidão de cada produto para cada canal, enriquece o cadastro com IA sob aprovação humana e publica nos marketplaces de forma controlada.

Sucesso é aumentar o número de produtos prontos para vender (checklist HUB 100% e qualidade de canal alta) sem nunca gravar algo errado no ERP ou num canal e sem estourar a cota da API do Bling.

## Positioning

O Bling é soberano: o HUB não é um segundo cadastro. Ele lê do ERP, sugere, e só escreve quando um operador aprova, sempre pelo mesmo limitador de cota das leituras. Publicação real nos canais é desligada por padrão e liberada por allowlist (piloto). Isso troca velocidade por confiança: nada sai do HUB sem rastro e sem clique.

## Operating Context

- ERP: Bling (API v3), uma conta. Limite de 3 requisições/s e 120.000/dia; o HUB pausa sozinho perto da cota diária e bloqueia (503) se o Redis do limitador cair.
- Canais: Nuvemshop ativa. Mercado Livre existe no código, mas está desligado até nova autorização; vínculos existentes são preservados.
- Rotina: sincronização do Bling, lotes de enriquecimento por IA (cron 03:00 e 12:00), revisão e aprovação em massa das sugestões, saneamento (duplicidades e cadastros frágeis), reconciliação de vínculos por SKU, piloto de publicação de 48h com allowlist antes do go-live.
- Interface em português do Brasil, números em pt-BR.

## Capabilities and Constraints

- PostgreSQL é o armazenamento de produção. O HUB guarda snapshots do Bling e reusa esses dados em vez de chamar o ERP de novo (GETs de catálogo nunca chamam o ERP nem recalculam CRE).
- Checklist do HUB (percentual de completude) e CRE (qualidade por canal) são métricas distintas e não se misturam em rótulos. Avaliação ausente não vira 0% nem 100%.
- IA (Gemini) só cria sugestões `pending`. Nada é aprovado automaticamente; aprovar faz PATCH no Bling e espelha localmente nas mesmas unidades do Bling (kg, cm). EAN nunca é inventado.
- **SEO vive no HUB (PIM) e vai para a Nuvemshop: todos os campos na criação; em anúncio existente, substitui só o SEO do modelo automático e preenche vazio, preservando edição manual (backup e rollback em `seo_overwrite_log`). Bling não recebe SEO (API não tem). Mercado Livre não tem campo de SEO. `handle` nunca é alterado em anúncio publicado.** Campos no HUB: `master_products.keywords`, `meta_description`, `seo_slug`. Ver `docs/arquitetura-reversa.md`.
- Publicação real exige `ENABLE_LIVE_PUBLISHING` e o SKU na `LIVE_PUBLISH_ALLOWLIST`; vínculo baixo de CRE não inventa vínculo nem muda limiar de publicação.
- Arquivar é local por padrão; inativar no ERP é opcional e exige admin.
- **Multi-tenant: planejado.** Hoje há uma conta Bling e uma loja Nuvemshop. Decisões novas (schema, autenticação, configuração por loja, credenciais, filas) devem evitar acoplamento a um único tenant, por exemplo flags e IDs de loja só em `.env` global. Modelo de tenancy, cobrança e onboarding de clientes ainda não foram decididos.

## Brand Commitments

Nome do produto: JH Sync Hub. Idioma da interface: português do Brasil.

## Evidence on Hand

- Regras operacionais e de verificação: `AGENTS.md`.
- Sistema visual e decisões de interface: `docs/design-system.md`.
- Não há clientes externos, depoimentos, benchmarks públicos nem preço definido. Não inventar.

## Product Principles

1. O ERP é a fonte da verdade; o HUB sugere e o operador decide.
2. Cota é recurso escasso: reusar dados locais e agrupar chamadas antes de chamar o Bling.
3. Falhar fechado: sem Redis, sem cota ou sem aprovação, nada é escrito.
4. Cada número leva a uma ação: indicadores abrem a lista filtrada correspondente.
5. Escalar sem perder rastro: operações em massa rodam em fila, com progresso e motivo por item.

## Accessibility & Inclusion

WCAG 2.1 AA nos temas claro e escuro, foco visível e navegação por teclado nos controles; o status nunca depende só de cor. Movimento reduzido é respeitado.
