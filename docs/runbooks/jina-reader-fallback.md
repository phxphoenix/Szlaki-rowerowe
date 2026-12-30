# Operational Runbook: `jina-reader-fallback`

- **Release / PR**: `v0.2.0` (draft) / `feat/jina-reader-fallback`
- **Owner / On-Call**: Szlaki Rowerowe Maintainers
- **Risk Tier**: `high` (`S1`, `S2`)
- **Affected Services / Datastores**: Next.js API Route `POST /api/import-url`, Admin UI `UrlImporterCard` (`/dodaj`, `/szlaki/[slug]/edytuj`), external upstream `https://r.jina.ai/` (zero database/schema impact)

## 1. Key Signals, Telemetry, SLOs & Alerts
- **Structured Logs**: Filter Vercel Function Logs for `POST /api/import-url` JSON events `import_url_completed` and `import_url_failed` by `requestId`. Logs record `{ event, requestId, mode, importMethod, targetOrigin, statusCode, durationMs }` — `targetOrigin` contains origin only (no query strings/credentials) and `JINA_API_KEY` / cookies / raw stacks are never logged.
- **Metrics & Health**:
  - `importMethod` breakdown (`direct`, `jina-fallback`, `jina-enriched`, `jina-direct`) and `durationMs` (direct timeout `8s`, Jina timeout `18s`, route `maxDuration = 45s`).
  - Target SLO: `< 30%` `502` error rate on Jina-routed admin imports; `p95` duration `< 25s`.
- **Health & Readiness Endpoints**: `GET /api/health` (HTTP `200`).

## 2. Feature-Flag / Canary Progressive Rollout Steps
1. **Access Boundary & Built-in Kill-Switch**: `POST /api/import-url` is strictly gated behind admin authentication (`isAuthenticatedRequest`). Callers can bypass Jina at any time with `{ "mode": "direct" }`, and `JINA_API_KEY` is optional.
2. **Stage 1 (Vercel Preview — Unauthenticated Key)**: Deploy with `JINA_API_KEY` unset; run smoke checks against SSR (`slaskie.travel`), explicit `mode: "direct"`, explicit `mode: "jina"` on a JS SPA, and SSRF block (`http://169.254.169.254/...`).
3. **Stage 2 (Production — Server-Only Secret)**: Configure `JINA_API_KEY` in Vercel Production as a **Secret** (never `NEXT_PUBLIC_*`) and promote deployment.
4. **Stage 3 (Observation — 24h)**: Monitor Vercel Function Logs for `import_url_failed` spikes or `durationMs` approaching `45_000`.
5. **Abort Criteria**: If `502` failure rate exceeds `30%` across 10+ admin imports, timeouts approach `45s`, or any SSRF/secret anomaly is suspected, immediately execute the rollback below.

## 3. Post-Deploy Smoke Checks
Execute immediately after deployment:
```bash
# 1. Health & readiness check
curl -fsS "https://<service-host>/api/health"

# 2. Unauthenticated boundary check (expect HTTP 401)
curl -sS -o /dev/null -w "%{http_code}\n" -X POST "https://<service-host>/api/import-url" \
  -H "Content-Type: application/json" \
  -d '{"url":"https://slaskie.travel/route/1019753"}'

# 3. Authenticated SSRF guard check (expect HTTP 400, zero r.jina.ai requests)
curl -sS -X POST "https://<service-host>/api/import-url" \
  -H "Cookie: <admin-session-cookie>" \
  -H "Content-Type: application/json" \
  -d '{"url":"http://169.254.169.254/latest/meta-data/","mode":"jina"}'

# 4. Authenticated direct fast-path check (expect HTTP 200, importMethod: "direct")
curl -fsS -X POST "https://<service-host>/api/import-url" \
  -H "Cookie: <admin-session-cookie>" \
  -H "Content-Type: application/json" \
  -d '{"url":"https://slaskie.travel/route/1019753"}'

# 5. Authenticated explicit Jina deep-mode check (expect HTTP 200, importMethod: "jina-direct")
curl -fsS -X POST "https://<service-host>/api/import-url" \
  -H "Cookie: <admin-session-cookie>" \
  -H "Content-Type: application/json" \
  -d '{"url":"https://example.org","mode":"jina"}'
```

## 4. Deterministic Rollback Command & Verification
1. **Immediate Mitigation (Disable Jina Key / Force Direct Mode)**:
   - Uncheck `Tryb głęboki (Jina Reader / strony JS)` in the admin UI or pass `"mode": "direct"` to `POST /api/import-url`; optionally remove `JINA_API_KEY` in Vercel Environment Variables if key rotation/revocation is needed.
2. **Code / Deployment Rollback**:
   ```bash
   # Revert the PR merge commit on main
   git revert -m 1 <merge-commit-sha>
   # OR promote previous known-good Vercel deployment via Vercel CLI / Dashboard
   ```
3. **Data / Migration Compatibility Note**: None — zero database schema changes or migrations exist in this release; rollback is 100% stateless.
4. **Post-Rollback Verification**:
   - Re-run smoke checks #1, #2, and #4 above and confirm `GET /api/health` returns `200`, unauthenticated `POST /api/import-url` returns `401`, and `slaskie.travel` direct import returns `200`.
