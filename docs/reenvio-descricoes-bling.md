# Reenvio das descrições aprovadas para o Bling

## O que aconteceu

Até o commit que introduziu a migration 46, a aprovação de sugestões de IA enviava a descrição no campo `descricao` e o SEO em `seo`. Nenhum dos dois existe no `ProdutosDadosPatchDTO` do Bling v3. O Bling ignorou esses campos sem erro, e o HUB gravou a descrição e o SEO no espelho local como se tivessem ido ao ERP. Nome, NCM, marca, peso, dimensões e EAN usam campos válidos e foram aplicados normalmente.

## O que mudou

- A descrição vai em `descricaoComplementar`, o mesmo campo que o sync lê (`connectors/bling/mappers.ts`).
- SEO (tags, meta description, slug) não é enviado: o Bling v3 não tem SEO por produto, nem em `/produtos`, nem em `/produtos/lojas`, nem em `/anuncios`. O SEO fica no HUB e só vai à Nuvemshop quando o produto é publicado (ver `docs/arquitetura-reversa.md`).
- O PATCH nunca envia `variacoes`, `preco` nem `estoque`.
- Cadastro com formato quebrado é recusado localmente (422), sem gastar cota: pai `V` sem variações (o Bling recusaria com "Obrigatório informar as variações do produto") e `E` sem componentes ("Obrigatório informar ao menos um componente"). A lista para correção no Bling sai em `GET /api/admin/catalog/broken-format-products.csv` (link na tela de Aprovação IA; o caminho antigo `empty-variation-parents.csv` continua funcionando), com as colunas `formato` e `motivo`. O HUB não altera `formato`.

## Espelho local

- `ai_enrichment_suggestions.bling_sync_status`: `NULL` (normal), `needs_resend` (aprovada, descrição nunca chegou ao Bling), `resent` ou `rejected_local` (formato quebrado: nenhuma nova tentativa resolve até o operador corrigir no Bling).
- A migration 46 só marcou as aprovadas com descrição como `needs_resend`. Nada foi apagado: a descrição e o SEO locais continuam sendo a cópia do trabalho da IA.

## Proteção contra sobrescrita

Não existe cron de Full Sync: o sync roda pelo botão "Sincronizar Bling", pelo refresh de produto e pelos webhooks do Bling. Todos passam pelo upsert de `orchestrator/pipeline.ts`, que copia `descricaoComplementar` para `master_products.description`. Enquanto o produto tiver uma sugestão `needs_resend`, o upsert preserva a descrição local. Depois do reenvio (`resent`), o Bling volta a ser a fonte e o sync aplica o que vier do ERP.

Por isso o sync não precisou ser desligado. Pausar só o sync deixaria os webhooks sobrescrevendo, e a proteção no upsert cobre os dois caminhos. `refreshMissingCommerce` só toca preço e estoque e não interfere.

## Reenvio

- `GET /api/admin/ai/resend-descriptions` mostra quantas estão `needs_resend` e quantas `resent`.
- `POST /api/admin/ai/resend-descriptions` (admin, 202) recebe `{ "ids": [...] }` para validar poucos itens ou `{ "limit": N }` para o lote. Exige um dos dois; sem teto explícito, recusa.
- Cada item envia **só** `descricaoComplementar`, pela `ai-approval-queue` (3 req/s, mesma cota das leituras). Progresso em `GET /api/admin/ai/approval-status?batchId=…`.
- Item com formato quebrado (local ou recusado pelo Bling) falha com o motivo e vira `rejected_local`, liberando a proteção do upsert.

## Resultado (14/12/2026)

Lote `f73343b5`: 11.016 itens em 1h21, 11.015 reenviados e 1 recusado pelo Bling (`PL-C-18W/840-4P`, `formato=E` com `componentes: []` no Bling, embora o snapshot local ainda mostrasse 2). Esse item foi marcado `rejected_local` pela migration 47.

Ordem combinada: validar em 3 produtos (pai sem variação, pai com variações reais, simples), conferir por GET no Bling, e só então rodar o lote em massa com autorização explícita.
