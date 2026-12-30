# ADR-0001: Hybrid Jina AI Reader Fallback for Trail URL Importer

- **Status**: Accepted
- **Date**: 2026-12-30
- **Related Spec**: `docs/specs/jina-reader-fallback.md`

## Context
The Trail URL Importer (`src/lib/importer/scraper.ts`, exposed via `POST /api/import-url`) fetches external cycling trail pages with a direct HTTP `GET` request (8s timeout, 2 MB cap) and parses metadata using regex-based HTML extraction (OpenGraph, JSON-LD, `<p>`, `<img>`, `.gpx` links, and `slaskie.travel` heuristics). This works quickly for server-rendered portals, but fails or returns empty/thin shells for two classes of sites:
1. Bot-protected / WAF-gated portals returning HTTP `403`, `429`, `5xx`, network errors, or timeouts.
2. JavaScript-rendered SPAs whose initial HTML contains only an empty shell without trail descriptions, telemetry, images, or GPX links.

Running a headless browser (Playwright/Puppeteer) inside production Vercel Functions adds heavy bundle size, memory overhead, and cold-start latency.

## Decision
Adopt a **hybrid direct-first + Jina AI Reader (`https://r.jina.ai/<URL>`) fallback and enrichment pipeline** with strict SSRF and direct-GPX trust boundaries:
1. **Direct-first primary path (`mode: "auto"`, default)**: Keep direct HTTP `GET` + HTML parsing (8s timeout, 2 MB cap) as the zero-cost, low-latency default path. Invoke Jina Reader automatically only when:
   - Direct fetch fails with a fallback-eligible transient/bot error (HTTP `403`, `429`, `>= 500`, `TimeoutError`, or network error), returning `importMethod: "jina-fallback"`; OR
   - Direct fetch returns `200` HTML with thin metadata (`!title || (content.length < 120 && gpxUrls.length === 0)`), merging results with `importMethod: "jina-enriched"` (and gracefully degrading to partial direct metadata if Jina fails during enrichment).
2. **Explicit modes (`"auto" | "direct" | "jina"`)**: Expose `mode` on `ImportUrlOptions` and `POST /api/import-url` (default `"auto"`), plus a compact deep/JS mode toggle checkbox in `UrlImporterCard.tsx`.
3. **Hard SSRF, DNS & non-HTML invariants**: Always run `validateSafeExternalUrl` and `assertSafeResolvedHost` on the target URL **before** any direct or Jina Reader request. `SsrfBlockedError`, DNS resolution failures, `400` malformed URLs, `404` Not Found, and `422` non-HTML/oversize direct responses MUST abort immediately and never fall back to Jina Reader. Never forward `Authorization` headers across redirect origins.
4. **Direct-only GPX downloads**: Never route `.gpx` downloads through `r.jina.ai`. Always fetch `.gpx` URLs discovered from HTML or Jina Reader directly via `fetchSafeExternalText` (SSRF + DNS + redirect checks, 8s timeout, 5 MB cap) and parse via `parseGpx`.
5. **Server-only optional authentication & Fluid Compute timeout headroom**: Pass optional `Authorization: Bearer <JINA_API_KEY>` strictly server-side (never exposed to clients or logs). Allocate `DEFAULT_JINA_TIMEOUT_MS = 18_000` (overridable via `jinaTimeoutMs`) and export `maxDuration = 45` on `src/app/api/import-url/route.ts` (Node.js default runtime on Vercel Fluid Compute; no Edge runtime).

## Alternatives Considered
1. **Headless browser (Playwright/Puppeteer) in Vercel Functions**:
   - *Pros*: Full in-house JS rendering with no third-party reader service.
   - *Cons*: Large bundle overhead (requires large-functions beta), slower cold starts, higher Active CPU/memory cost, and Chromium sandbox maintenance. Rejected for disproportionate operational complexity.
2. **Route all imports (including `.gpx`) unconditionally through Jina Reader**:
   - *Pros*: Single code path.
   - *Cons*: Adds external latency and rate-limit dependency even on fast SSR sites like `slaskie.travel`, risks corrupting/truncating XML GPX tracks via reader markdown conversion, and breaks existing `IMP-01..IMP-03` direct-fetch invariants. Rejected.
3. **Keep direct fetch only (status quo)**:
   - *Pros*: Zero external dependency.
   - *Cons*: Fails completely on bot-protected portals and JS-rendered SPAs, forcing manual trail entry. Rejected.

## Consequences
- **Positive**: Preserves zero extra latency on static/SSR portals, handles WAF-blocked and SPA trail sites gracefully, maintains complete backward compatibility for existing callers and tests, and avoids headless-browser bloat.
- **Trade-offs & Risks**: Adds optional runtime dependency on `https://r.jina.ai/` (subject to public rate limits unless `JINA_API_KEY` is configured) and up to ~18s additional latency on fallback/enrichment paths. Target URLs processed via Jina are transmitted to Jina AI's public reader endpoint.
- **Compliance / Guardrails**:
  - `validateSafeExternalUrl` + `assertSafeResolvedHost` enforced before Jina dispatch in all modes (`risk: "high"` review by `sdlc-secops`).
  - `resolveHttpUrl` filters all extracted Jina image/GPX links to `http:` / `https:` only.
  - Cross-origin redirect `Authorization` header stripping prevents `JINA_API_KEY` leakage.
  - Automated unit tests (`src/lib/importer/scraper.test.ts`) and API route tests (`tests/api/import-url.test.ts`) assert every SSRF, non-HTML, GPX direct-only, and secret-hygiene invariant.
