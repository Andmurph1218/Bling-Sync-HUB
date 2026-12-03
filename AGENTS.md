# Project notes

- The authoritative production database is PostgreSQL via `DATABASE_URL`. SQLite files under `data/state/` are test/tool remnants.
- Catalog `checklist.percent` and integration `percent` describe the mandatory HUB checklist, not channel CRE quality. Keep their labels distinct from CRE scores.
- `channel_readiness_scores` stores CRE per variant. Catalog readiness uses the lowest score among active variants for each channel; missing or partial evaluations must not become an invented 0% or 100%.
- Read channel scores and recommendations in batches. Catalog GET requests must not recalculate CRE or call the ERP.
- `POST /api/catalog/products/:id/recalculate-readiness` is an operator/admin action using only local data. The existing CRE function persists both scores and their corresponding `channel_readiness_history`.
- Channel linkage and channel quality are independent. Low CRE must not invent a link or silently change publication thresholds.

# Verification

Run from the repository root:

- `npm run test --workspace=@bling-sync/api`
- `npm run typecheck --workspace=@bling-sync/api`
- `npm run build --workspace=@bling-sync/api`
- `npm run typecheck --workspace=@bling-sync/web`
- `npm run test:ui --workspace=@bling-sync/web`
- `npm run build --workspace=@bling-sync/web`

UI tests start isolated services on ports 3100 and 3101 and use mocked API responses. Do not run the Next.js build concurrently with these tests because both use `apps/web/.next`.
