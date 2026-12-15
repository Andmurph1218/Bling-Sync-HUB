# Project notes

- The authoritative production database is PostgreSQL via `DATABASE_URL`. SQLite files under `data/state/` are test/tool remnants.
- Catalog `checklist.percent` and integration `percent` describe the mandatory HUB checklist, not channel CRE quality. Keep their labels distinct from CRE scores.
- `channel_readiness_scores` stores CRE per variant. Catalog readiness uses the lowest score among active variants for each channel; missing or partial evaluations must not become an invented 0% or 100%.
- Read channel scores and recommendations in batches. Catalog GET requests must not recalculate CRE or call the ERP.
- `POST /api/catalog/products/:id/recalculate-readiness` is an operator/admin action using only local data. The existing CRE function persists both scores and their corresponding `channel_readiness_history`.
- Channel linkage and channel quality are independent. Low CRE must not invent a link or silently change publication thresholds.
- Catalog advanced filters use AND between fields and comma-separated OR values within the same facet. `status=prontos` aliases the legacy `ready` status; it means HUB checklist 100%, independently of CRE.
- Catalog counters use search plus advanced filters before tab selection and pagination. Keep all counters in one aggregate query, and do not materialize `last_bling_snapshot` in the catalog CTE.
- `has_image` means any `product_images` row, not an eligible cover. Channel attention filters must mirror the displayed integration checklist, including local seller-warehouse and existing-listing checks.
- The catalog filter drawer owns advanced fields, not the debounced `q` search; applying a stale drawer draft must not erase a newer search. Only multi-value facets split on commas, never SKU/name/brand text.
- Keep `catalog_base` single-consumer so PostgreSQL can inline it and retain product cardinality estimates. Variant/CRE ID scopes use parameterized `master_products` subqueries; reusing a materialized base there caused a 1-row estimate and a >30s CRE nested loop in production. `pg-mem` does not parse explicit materialization modifiers.

# Verification

Run from the repository root:

- `npm run test --workspace=@bling-sync/api`
- `npm run typecheck --workspace=@bling-sync/api`
- `npm run build --workspace=@bling-sync/api`
- `npm run typecheck --workspace=@bling-sync/web`
- `npm run test:ui --workspace=@bling-sync/web`
- `npm run build --workspace=@bling-sync/web`

UI tests start isolated services on ports 3100 and 3101 and use mocked API responses. Do not run the Next.js build concurrently with these tests because both use `apps/web/.next`.
- AI enrichment (`ai-enrichment-queue`) only writes `ai_enrichment_suggestions` rows with status `pending`. Nothing reaches the ERP without an operator clicking "Aprovar"; approval calls `ErpConnector.updateProductData` (PATCH /produtos/{id}) through the same `bling:rate_limit` Redis slot as reads — `bling_rate_limiter_unavailable` surfaces as 503 to the operator.
- Custo do Gemini: 1 chamada por produto (`enrichProduct`, JSON único validado com zod em `gemini-product-enrichment.ts`); `ENRICH_INSTRUCTIONS` é fixo e vem no início do prompt (cache implícito), dados do produto no fim. Toda chamada real passa por `reserveGeminiCalls` (INCRBY atômico em `gemini:day:<dia PST>:calls`; limite → `GeminiDailyCapError`, job vai para `delayed` até a meia-noite do Pacífico). Lotes > `AI_BATCH_API_MIN` vão pela Batch API (`gemini:batch:jobs` no Redis, polling de 1 h). Candidatos: só quem tem NCM/descrição/slug vazio ou nunca foi avaliado, fora sugestão pendente ou revisada em `AI_SUGGESTION_TTL_DAYS`. `AUTO_ENRICH_DAILY=false` remove o repeatable do Redis.
- Gemini 402 ("prepayment credits are depleted") = crédito do projeto da `GEMINI_API_KEY` esgotado no AI Studio. O worker registra `Gemini 402: crédito esgotado…` no máximo 1 vez por minuto (com `productsAffected`) e para as etapas restantes do job. A chave entra no processo pelo systemd/.env na inicialização: trocar a chave exige `systemctl restart bling-hub-api` (sem recarga automática).
- The Gemini client is injected in tests (`GeminiTextClient`); the real `@google/genai` SDK is ESM and must be loaded via dynamic `import()` since the API is CommonJS. Model comes from `GEMINI_MODEL` (default `gemini-3.5-flash-lite`). `detectDuplicate` exists but is not wired to a queue yet (Fase 2).
- Suggested descriptions are sanitized with `sanitize-html` before storage; the UI may render them with `dangerouslySetInnerHTML` only because sanitization happens at write time.
- Saneamento: `duplicate_alerts` guarda 1 alerta por produto (par espelhado); o job `dedup` analisa só o canônico (menor `erp_id`) e grava `ai_verdict` nos dois lados. Resolver fecha o arquivado como `merged` e o mestre como `resolved`.
- O detector de duplicidade (a cada 6h) não recria alerta para par já fechado com `ai_verdict` dentro de `DEDUP_VERDICT_TTL_DAYS` (default 30) e fecha de volta, com o veredito original, alertas reabertos sem veredito depois desse fechamento. Alerta `open` sem par fechado é pendência real. `POST /api/admin/duplicates/scan?force=true` (admin) ignora a memória.
- `startAutoEnrichScheduler` remove repeatables `auto-enrich` com cron diferente de `AUTO_ENRICH_CRON` antes de agendar.
- Cadastros frágeis: pré-filtro SQL (preço/estoque/imagem/nome via JOINs agregados — sem subquery correlacionada no SELECT, que o pg-mem não resolve); só 3+ critérios vão ao `classifyFragile` do Gemini. Arquivar é local (`archived_at`); `inactivateInErp` é flag opcional e exige admin.
- `updateProductData` aceita `status: 'A'|'I'` → `situacao` no PATCH do Bling.
- PATCH de produto segue o `ProdutosDadosPatchDTO` oficial: descrição rica em `descricaoComplementar` (o sync lê esse campo) e curta em `descricaoCurta` (texto puro, recortada da rica por `deriveShortDescription`; só preenche curta vazia — nunca sobrescreve a do ERP), nunca `descricao`/`seo` (não existem) nem `variacoes`/`preco`/`estoque`. SEO é dado de conteúdo do HUB (PIM). É enviado ao marketplace **somente** quando o operador publica o produto. Não existe push em massa de SEO nem atualização de SEO de anúncio existente fora do fluxo de publicação. O Bling não recebe SEO (API v3 não tem os campos). O Mercado Livre não tem campo de SEO. O único destino real é a Nuvemshop, na criação (POST /products). O publish inclui `seo_title`, `seo_description`, `tags` e `handle` via `buildNuvemshopDraft` → `buildNuvemshopProductBody` (teste: `publish-queue.test.ts`). As tabelas `seo_overwrite_log` e os lotes com tab `seo_nuvemshop`/`seo_rollback` são histórico do push removido. Pai `formato=V` com `variacoes: []` e `formato=E` sem `estrutura.componentes` no snapshot são recusados localmente (422) sem chamar o ERP; no reenvio viram `bling_sync_status = 'rejected_local'`. O espelho grava peso em kg e dimensões em cm (a sugestão vem em g/mm).
- pg-mem (só nos testes) erra JOIN `ai_enrichment_suggestions s JOIN master_products mp ON mp.id = s.product_id` em alguns casos e devolve vazio; escreva com `master_products` primeiro (`FROM master_products mp JOIN ai_enrichment_suggestions s ON s.product_id = mp.id`), que é equivalente no Postgres.
- `ai_enrichment_suggestions.bling_sync_status = 'needs_resend'` marca descrições aprovadas que nunca chegaram ao Bling; enquanto existir, o upsert do pipeline preserva `master_products.description`. Ver `docs/reenvio-descricoes-bling.md`.
