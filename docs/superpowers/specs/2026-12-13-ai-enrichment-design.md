# Enriquecimento por IA (Gemini) — Lote teste de 50 produtos

## Intenção

Milhares de produtos têm cadastro incompleto (sem NCM, descrições pobres) e há
duplicidades. Este módulo usa o Google Gemini para **sugerir** correções em
massa, com **aprovação humana obrigatória** antes de qualquer escrita no Bling.

## Goals / Non-goals / Anti-goals

- **Goals:** sugerir NCM (8 dígitos + justificativa) e descrição rica em HTML
  para um lote de 50 produtos; revisão em lote na UI; aprovação grava no Bling.
- **Non-goals:** fila de deduplicação (Fase 2 — `detectDuplicate` existe no
  serviço mas não é acionada); recálculo de CRE; alteração de variantes.
- **Anti-goal:** qualquer escrita no Bling sem clique em "Aprovar".

## Decisões aprovadas pelo operador

- Modelo `gemini-3.5-flash-lite` via `GEMINI_MODEL` (o 1.5-flash foi descontinuado).
- "Aprovar" executa o `PATCH /produtos/{id}` **real e imediato** no Bling
  (~1 req por aprovação), obrigatoriamente pelo `ScheduledLimiter` Redis.
  Redis fora → erro amigável, sem fallback silencioso.
- Nada é gravado sem aprovação.

## Componentes

### Configuração

- `.env.example` + `env.ts`: `GEMINI_API_KEY` (opcional no boot; ausência →
  erro amigável na rota/worker), `GEMINI_MODEL` (default `gemini-3.5-flash-lite`),
  `AI_BATCH_SIZE` (default 50).
- SDK `@google/genai` (versão pinada ≥7 dias no npm).

### `gemini-enrichment.service.ts` (`apps/api/src/services/`)

- `suggestNcm(productName, description)` → `{ ncm: string(8) | null, justification }`.
  Resposta JSON forçada (`responseMimeType: application/json`) + validação zod;
  NCM fora do formato vira `null`.
- `generateRichDescription(productName, brand, category)` → HTML sanitizado
  com `sanitize-html` (whitelist `p, ul, ol, li, strong, em, br, h3`).
- `detectDuplicate(productA, productB)` → `{ duplicate: boolean, justification }`
  (implementado, não acionado neste lote).
- Cliente injetável para testes — nenhum teste chama a API real.

### Escrita no ERP — `updateProductData`

- `BlingCatalogReader.update(externalId, body)` e `ErpConnector.updateProductData(erpId, data)`.
- `httpsSend`/`runBlingCall`/`call` aceitam `'PATCH'` com semântica de POST
  (não repete timeout/5xx; 429 honra Retry-After e penalidade global).
- Mapeamento Bling v3: `title → nome`, `description → descricao`,
  `ncm → tributacao.ncm`.
- A rota de aprovação também atualiza o espelho local (`ncm`,
  `ncm_status='valid'`, `ncm_validated_*`, `description`).

### Fila `ai-enrichment-queue`

- Um job por produto (`jobId: ai-enrich-<productId>`), `concurrency: 1`,
  `limiter: { max: 1, duration: 2000 }` → 1 produto a cada 2 s (Gemini + Bling seguros).
- Worker: lê nome/marca/categoria/descrição locais, chama Gemini apenas para os
  campos faltantes, insere `ai_enrichment_suggestions` (`status='pending'`),
  loga progresso `ia lote: x/50`. Falha → retry BullMQ → dead-letter.
- Worker inicia em `server.ts` junto dos demais.

### Migration 40 — `ai_enrichment_suggestions`

```sql
id uuid PK, product_id uuid FK → master_products,
suggested_ncm varchar(8), ncm_justification text,
suggested_description text, model text,
status text CHECK ('pending','approved','rejected') DEFAULT 'pending',
created_at, reviewed_at, reviewed_by → users
```
Índices: `(status, created_at)`; **único parcial** em `product_id`
`WHERE status='pending'` (evita sugestão duplicada por clique duplo).

### Rotas (`routes/ai-enrichment.ts`, montado no `app.ts`)

- `POST /api/admin/ai/enrich-test-batch` (admin): seleciona até `AI_BATCH_SIZE`
  produtos ativos com `description IS NULL/''` **ou** `ncm IS NULL/''`, sem
  sugestão pendente, e enfileira. Retorna `{ accepted, queued }`.
- `GET /api/admin/ai/suggestions?status=pending` (admin+operator).
- `POST /api/admin/ai/suggestions/:id/approve` (admin): PATCH no Bling via
  limiter → status `approved` + espelho local atualizado. Falha do limiter →
  503 "Sistema de proteção de cota indisponível, tente novamente em instantes".
- `POST /api/admin/ai/suggestions/:id/reject` (admin): só marca `rejected`.
- `POST /api/admin/ai/suggestions/approve-batch` `{ ids: [] }` (admin):
  aprovação sequencial, retorna sucesso/erro por item.

### UI — aba Problemas

- Botão **"Enriquecer com IA (Lote Teste)"** → POST + toast
  "N produtos enviados para a IA".
- Sub-aba **"Aprovação IA"**: lista pendentes (produto, NCM sugerido +
  justificativa, descrição sugerida sanitizada), seleção múltipla,
  **Aprovar** (individual/em lote) e **Rejeitar**. Erro de cota exibido como
  toast amigável.

## Verificação

Suites padrão do AGENTS.md (API tests/typecheck/build, web typecheck/UI/build).
Testes novos: parsing/validação das respostas Gemini (mock), sanitização de
HTML, seleção do lote, aprovação chama `updateProductData` e grava local,
rejeição não chama o ERP, limiter indisponível → 503, dedupe por produto.
