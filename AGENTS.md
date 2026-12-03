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
