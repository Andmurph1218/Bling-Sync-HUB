# Go-Live — Checklist para `ENABLE_LIVE_PUBLISHING=true`

Pré-requisitos para ligar a publicação em massa nos canais. Cada item tem
como verificar e quem aprova. **Não ligar a flag antes de todos os itens.**

## 1. Backlog de IA zerado (ou < 10%)

O enriquecimento deve estar praticamente concluído para que os anúncios
subam com NCM e descrição.

```text
GET /api/ai/backlog  →  progressPct ≥ 90  (backlog < 10% de totalActive)
```

- Card "Backlog de Enriquecimento IA" na Home mostra o progresso.
- O job diário (`AUTO_ENRICH_DAILY=true`, 03:00) processa 500/dia.
- Sugestões pendentes precisam ser **aprovas em lote** pelo operador em
  Problemas → Aprovação IA — a fila só gera sugestão, não aplica nada sozinha.

## 2. Catálogo sem duplicidades e sem frágeis

- `Problemas → Saneamento do Catálogo`: `Duplicidades (0)` e
  `Cadastros frágeis (0)`.
- Pares `different` confirmados, pares `same_product` mesclados.
- `disposable` arquivados localmente (`archived_at`), `useful` enriquecidos.

## 3. Todos os depósitos classificados (Venda × Full)

- Canais → Depósitos: todo depósito com papel definido
  (venda direta ou fulfillment/full) — sem depósito "indefinido".
- Sem classificação, o estoque agregado pode vender item sem saldo no canal.

## 4. Categorias mapeadas no Bling (Multiloja)

- Integrações → Mapeamento de categorias: as categorias referenciadas pelos
  produtos têm `bling_loja_id` para cada canal ativo (Nuvemshop, Mercado Livre).
- Sem mapeamento, a publicação cai em categoria genérica ou falha no canal.

## 5. Piloto de 48h com 10 SKUs validado

- Escolher 10 SKUs representativos (com NCM, descrição, imagem, estoque).
- Publicar com `ENABLE_LIVE_PUBLISHING=true` **restrito ao piloto**.
- Validar em 48h: anúncio criado, preço correto, estoque sincronizando,
  pedido de teste fluindo, sem erro nas dead letters.
- Só depois do piloto: liberar o lote inteiro.

## Depois do Go-Live

- Monitorar `Problemas` (dead letters agrupadas) e a fila de publicação
  no dashboard de filas.
- `ENABLE_LIVE_PUBLISHING=false` desliga a publicação em massa sem
  desfazer anúncios já publicados.
