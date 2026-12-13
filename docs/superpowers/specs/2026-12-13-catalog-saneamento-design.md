# Saneamento do Catálogo — Design (2026-12-13)

## Intent
Antes de escalar o enriquecimento IA para ~30 mil produtos, remover do catálogo ativo
duplicidades e cadastros frágeis ("lixo") para não gastar cota do Gemini com produtos inúteis.

## Decisões aprovadas
- Arquivamento é **local-only** (`archived_at = now()`); nenhum PATCH no Bling por padrão.
- Flag `inactivateInErp` existe na rota, **desligado por padrão** e restrito a admin.
- Migration 41: `ai_verdict`/`ai_justification` em `duplicate_alerts` (+ status `merged`)
  e nova tabela `catalog_fragile_candidates`.
- Pré-filtro SQL (3+ critérios) antes do Gemini — cota só para candidatos reais.
- Par espelhado de duplicidade: IA analisa 1 alerta por par; ao resolver, o alerta do
  produto arquivado vira `merged` e o do mestre vira `resolved`.

## Partes

### Migration 41 (`1729080000041_catalog-saneamento.ts`)
- `duplicate_alerts`: + `ai_verdict text CHECK (ai_verdict IN ('same_product','different'))`,
  `ai_justification text`; status CHECK passa a aceitar `'merged'`.
- `catalog_fragile_candidates`:
  `id`, `product_id uuid UNIQUE REFERENCES master_products(id) ON DELETE CASCADE`,
  `criteria_count int`, `criteria jsonb`, `ai_verdict text CHECK IN ('disposable','useful')`,
  `ai_justification text`, `status text CHECK IN ('pending','archived','dismissed')`,
  `created_at`, `reviewed_at`.

### Fila (reusa `ai-enrichment-queue`, 1 job / 2 s, concurrency 1)
- Job `dedup` `{alertId}`: resolve o par (alerta canônico = `erp_id < external_id`),
  chama `detectDuplicate(a, b)`, grava `ai_verdict`/`ai_justification` no alerta e no espelho.
- Job `fragile` `{productId}`: chama `classifyFragile` → grava em `catalog_fragile_candidates`.

### `fragile-catalog.service.ts`
- `selectFragileCandidates()`: produtos ativos com ≥3 de:
  preço=0 (nenhuma variante com `price > 0`), estoque=0 (soma `variant_stock_balances` = 0
  ou sem saldo), sem imagem (`product_images` sem `is_cover_eligible`),
  nome < 15 chars **ou** nome == `erp_sku` (SKU mascarado).
- `classifyFragile(productId, service)`: prompt "produto real ou cadastro de teste/erro?"
  → `disposable` | `useful` + justificativa (zod, JSON forçado).

### Rotas (`ai-enrichment.ts`, admin/operator; `inactivateInErp` só admin)
- `POST /api/admin/ai/dedup-scan` — enfileira pares `open` sem veredito.
- `POST /api/admin/ai/fragile-scan` — pré-filtro SQL → enfileira candidatos.
- `GET /api/admin/ai/saneamento` — pares (com veredito) + frágeis pendentes.
- `POST /api/duplicates/:id/resolve` — estendido: `{action:'archive', masterId}`,
  fecha espelho como `merged`; opcional `inactivateInErp` (admin) → `updateProductData`
  com `status:'I'` via limiter Redis.
- `POST /api/admin/ai/saneamento/archive` — `{productIds[], inactivateInErp?}`:
  `archived_at = now()` + candidato vira `archived`.

### UI (`/problemas` → sub-aba "Saneamento do Catálogo")
- Botões "Verificar duplicidades (IA)" e "Escanear cadastros frágeis".
- Seção Duplicidades: par A×B, veredito IA, radio mestre, "Mesclar e Arquivar".
- Seção Frágeis: checkboxes, critérios, veredito; "Arquivar Selecionados".
- Checkbox "Também inativar no Bling" visível só para admin, desmarcado.

## Anti-goals
- Nenhum delete físico; nenhuma escrita no Bling sem flag explícita do admin.
- IA não decide arquivamento — só classifica; a decisão é do operador.
