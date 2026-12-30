# Specification: Hybrid Jina AI Reader Fallback for Trail URL Importer

- **Slug**: `jina-reader-fallback`
- **Track**: `feature`
- **Context**: `brownfield`
- **Status**: `Draft`
- **Date**: `2026-12-30`
- **UI Surface Assessment**: `Visual UI In Scope: false`

## 1. Problem Statement & Goal
The Trail URL Importer (`src/lib/importer/scraper.ts` exposed via `POST /api/import-url` and `UrlImporterCard.tsx`) currently relies solely on a direct HTTP `GET` fetch with an 8-second timeout and regex-based HTML extraction (OpenGraph, JSON-LD, `<p>`, `<img>`, `.gpx` links, and `slaskie.travel` heuristics). While fast and effective for server-rendered portals like `slaskie.travel`, direct fetching fails or returns empty/thin metadata for two common classes of cycling trail websites:
1. **Bot-protected / WAF-gated portals** that return HTTP `403`, `429`, `5xx`, or time out against non-browser user agents.
2. **JavaScript-rendered Single Page Applications (SPAs)** (e.g., React/Vue/Angular route portals) whose initial HTML contains only a shell (`<div id="root"></div>`) and minimal boilerplate without trail descriptions, telemetry, images, or GPX links.

**Goal**: Implement a **Hybrid Jina AI Reader (`https://r.jina.ai/<URL>`) fallback and enrichment pipeline** that:
- Keeps the existing direct `fetch` + HTML/OG/JSON-LD/`slaskie.travel` extractor as the zero-dependency, low-latency primary path.
- Automatically falls back to or enriches results via Jina AI Reader (`Accept: application/json`, `X-With-Links-Summary: true`, `X-With-Images-Summary: true`, optional `Authorization: Bearer <JINA_API_KEY>`) when direct fetch fails (HTTP `403`/`429`/`5xx`, network error, or timeout) or yields thin/SPA HTML.
- Supports explicit import modes (`"auto" | "direct" | "jina"`) in the backend API and a compact "deep/JS mode" checkbox in the existing admin `UrlImporterCard`.
- Preserves all existing SSRF protections (`validateSafeExternalUrl` + `assertSafeResolvedHost`) **before** any outbound direct or Jina Reader request, and **never** routes `.gpx` file downloads through Jina Reader.

## 2. Scope Boundaries
### In Scope
- Hybrid fetch orchestration in `src/lib/importer/scraper.ts` supporting `mode: "auto" | "direct" | "jina"` (default `"auto"`).
- Jina AI Reader client integration (`https://r.jina.ai/<validatedUrl>`) with:
  - Headers: `Accept: application/json`, `X-With-Links-Summary: true`, `X-With-Images-Summary: true`, and optional `Authorization: Bearer <JINA_API_KEY>` when `process.env.JINA_API_KEY` (or option override) is non-empty.
  - Dedicated timeout (`DEFAULT_JINA_TIMEOUT_MS = 18_000`, configurable via `ImportUrlOptions.jinaTimeoutMs`) while keeping `DEFAULT_TIMEOUT_MS = 8_000` for direct HTML and GPX fetches.
  - Response size cap (`2 MB` via `readResponseTextWithLimit`).
- Structured extractor for Jina Reader JSON responses (`extractTrailMetadataFromJinaResponse`) producing `ImportedTrailMetadata` (title, short description, markdown/plain content, deduplicated HTTP/HTTPS `imageUrls` & `coverImageUrl`, detected `.gpx` / `slaskie.travel` GPX links, `sourceName`, `region`, and inferred telemetry).
- Deterministic merge helper combining partial direct HTML metadata with Jina Reader enrichment when direct HTML is thin.
- Optional backward-compatible `importMethod?: "direct" | "jina-fallback" | "jina-enriched" | "jina-direct"` field on `ImportedTrailMetadata`.
- API contract extension in `src/app/api/import-url/route.ts` accepting optional `mode: z.enum(["auto", "direct", "jina"]).optional().default("auto")` and exporting `export const maxDuration = 45;` for Vercel Fluid Compute headroom.
- Minimal admin UI enhancement in `src/components/forms/UrlImporterCard.tsx`:
  - A native checkbox reusing existing `TrailForm` checkbox patterns to toggle explicit Jina Reader deep/JS mode (`mode: "jina"` vs `"auto"`).
  - Reflecting the import strategy (e.g., Jina Reader fallback/deep mode) in the existing `successSummary` status message.
- Environment documentation for optional `JINA_API_KEY` in `.env.example`.
- Unit, characterization, and API route tests covering direct fast path, fallback/enrichment triggers, explicit modes, SSRF invariants, GPX direct-only invariant, Jina JSON parsing edge cases, and auth/validation boundaries.

### Out of Scope (Non-Goals)
- Routing `.gpx` downloads through Jina AI Reader or any third-party proxy.
- Headless browser scraping (Playwright/Puppeteer) inside production Vercel Functions.
- Paid Jina AI account management, billing UI, or client-side Jina API key entry.
- Database schema changes or migrations (no new DB columns or tables).
- Redesigning `UrlImporterCard`, `TrailForm`, or introducing new visual design tokens/pages.
- Automated re-scraping / background cron refresh of previously imported trails.

### Brownfield Reconnaissance
- **Module Dependency Map**:
  - **Upstream callers**:
    - `src/components/forms/UrlImporterCard.tsx` (Client Component inside `src/components/forms/TrailForm.tsx`, used by `/dodaj` and `/szlaki/[slug]/edytuj`) -> calls `POST /api/import-url`.
    - `src/app/api/import-url/route.ts` -> authenticates via `isAuthenticatedRequest` (`src/lib/auth/session.ts`), validates body via `zod`, invokes `importTrailFromUrl`.
  - **Core module**:
    - `src/lib/importer/scraper.ts` -> exports `validateSafeExternalUrl`, `assertSafeResolvedHost`, `isBlockedIpAddress`, `extractTrailMetadataFromHtml`, `importTrailFromUrl`, `SsrfBlockedError`, `UrlImportError`, `ImportUrlOptions`, `ImportedTrailMetadata`.
  - **Downstream dependencies**:
    - `src/lib/gpx/parser.ts` (`parseGpx`, `ParsedGpxResult`) for direct GPX parsing.
    - `src/lib/constants/regions.ts` (`Difficulty`, `RegionSlug`, `Surface`).
    - Node built-ins: `node:dns/promises`, `node:net`, global `fetch`, `AbortSignal.timeout`.
- **Blast Radius**:
  - `src/lib/importer/scraper.ts` (core logic, new Jina client/extractor/merge helpers, `ImportUrlOptions`, `ImportedTrailMetadata`).
  - `src/app/api/import-url/route.ts` (optional `mode` request body field, `maxDuration = 45`).
  - `src/components/forms/UrlImporterCard.tsx` (optional deep-mode checkbox + status message enrichment).
  - `.env.example` (document optional `JINA_API_KEY`).
  - `src/lib/importer/scraper.test.ts` and new/extended API route tests (e.g., `tests/api/import-url.test.ts`).
  - No impact on `src/db/schema.ts`, `src/lib/trails/repository.ts`, `TrailForm.tsx` form submission schema, or public catalog routes.
- **Existing Contracts & Invariants**:
  1. `POST /api/import-url` requires an authenticated admin session (`isAuthenticatedRequest` -> HTTP `401` otherwise).
  2. `POST /api/import-url` with `{ url }` (without `mode`) MUST continue to work identically (defaulting to `mode: "auto"`).
  3. `SsrfBlockedError` maps to HTTP `400`; `UrlImportError` maps to its `statusCode` (`400 | 422 | 502`).
  4. Non-HTML 200 responses on direct fetch (e.g. `application/pdf` -> `UrlImportError(422)`) and oversize payloads (`> 2 MB` -> `UrlImportError(422)`) MUST still fail with `422` and MUST NOT trigger Jina fallback.
  5. Existing `IMP-01`, `IMP-02`, and `IMP-03` tests in `src/lib/importer/scraper.test.ts` assert exact `requestedUrls` for pages that already have a title and GPX link (e.g., `<meta property="og:title" content="Pogoria GPX" />` + `<a href="/download/route/gpx/1019753">GPX</a>`). Therefore, the thin-HTML heuristic MUST NOT treat pages with both a title and a detected GPX URL (or sufficient body content `>= 120` chars) as thin, preserving zero extra fetches for those cases.
  6. GPX fetch/parse errors (SSRF block, redirect to private IP, 404, malformed XML, `> 5 MB`) MUST continue to yield `parsedGpx: null` without failing metadata import.
- **Characterization Test Plan**:
  - Before refactoring `src/lib/importer/scraper.ts`, verify that all existing tests in `src/lib/importer/scraper.test.ts` (`IMP-01`, `IMP-02`, `IMP-03`) pass unmodified as the baseline characterization suite.
  - Add API-level characterization tests for `POST /api/import-url` (unauthenticated `401`, invalid JSON `400`, missing `url` `400`, SSRF `400`, non-HTML `422`, happy path `200`) since no dedicated `tests/api/import-url.test.ts` exists yet.

### UI Surface Assessment
- **Visual UI In Scope**: `false`
- **Rationale**: This feature is primarily a backend scraper/importer resilience enhancement. The only UI touchpoint is adding a single native checkbox (reusing the existing `TrailForm` checkbox pattern) and an inline note inside the existing `successSummary` banner of `UrlImporterCard.tsx`, with zero new pages, views, modals, layout redesigns, or design system changes (existing *Velo Pulse* styling in `docs/DESIGN_SYSTEM.md` is reused verbatim).
- **Candidate UI Modules**: `None (not_applicable)`

## 3. Actors, Permissions & Security Boundaries
- **Admin (Authenticated Owner)**: Logged in via `/logowanie` (`HttpOnly` JWT session cookie). Can call `POST /api/import-url` with `{ url, mode? }` and use `UrlImporterCard` on `/dodaj` and `/szlaki/[slug]/edytuj`.
- **Unauthenticated Visitor**: Denied access to `POST /api/import-url` with HTTP `401` before any URL validation, DNS lookup, or external fetch occurs.
- **SSRF Security Boundary**:
  - `validateSafeExternalUrl(rawUrl)` and `assertSafeResolvedHost(url, resolveDns)` MUST execute on the target URL before **any** direct fetch **or** Jina Reader request.
  - `SsrfBlockedError` (blocked protocol, credentials in URL, localhost/private IP, DNS rebinding to private IP, or redirect hop to private IP) MUST abort immediately and NEVER fall back to Jina Reader.
  - Jina Reader requests target only the fixed origin `https://r.jina.ai/` (configurable only via internal test option `jinaBaseUrl`, never from user input) with `redirect: "manual"` (rejecting redirects to unsafe hosts).
  - All URLs extracted from Jina Reader (`imageUrls`, `gpxUrls`, `coverImageUrl`) MUST be filtered through `resolveHttpUrl` (allowing only `http:` / `https:`; rejecting `javascript:`, `data:`, etc.).
  - GPX files discovered via either direct HTML or Jina Reader MUST be fetched strictly via `fetchSafeExternalText` (full SSRF + DNS + redirect + 5 MB cap + 8s timeout) and NEVER via `r.jina.ai`.
- **Secret Handling Boundary**:
  - `JINA_API_KEY` is strictly server-side (`process.env.JINA_API_KEY`), never exposed to client bundles, never logged, and never included in HTTP error responses.

## 4. User Journeys / Functional Flows
1. **Primary Flow — Fast Direct Import (`mode: "auto"`, static/SSR site)**:
   - Admin pastes a URL (e.g., `https://slaskie.travel/route/1019753`) in `UrlImporterCard` (checkbox unchecked -> `mode: "auto"`).
   - Server validates session, runs `validateSafeExternalUrl` + `assertSafeResolvedHost`, fetches HTML directly (8s timeout, 2 MB limit), extracts metadata.
   - Metadata is not thin (has `title` and either `content.length >= 120` or `gpxUrls.length > 0`).
   - Jina Reader is **not** called.
   - Detected `.gpx` URLs are fetched directly via `fetchSafeExternalText` and parsed with `parseGpx`.
   - Returns `200` with `ImportedTrailMetadata` (`importMethod: "direct"`).
2. **Automatic Fallback Flow — Direct Fetch Failure (`mode: "auto"`, WAF / 403 / 429 / 5xx / timeout / network error)**:
   - Direct fetch fails with HTTP `403`, `429`, `5xx`, timeout, or network error (not `SsrfBlockedError`, not `422` non-HTML/oversize).
   - Importer automatically calls `https://r.jina.ai/<validatedUrl>` with JSON/summary headers, optional `Bearer` token, and 18s timeout.
   - Parses Jina JSON into `ImportedTrailMetadata` (`importMethod: "jina-fallback"`), infers telemetry and `slaskie` region when applicable, and directly fetches any detected `.gpx` URL via `fetchSafeExternalText` + `parseGpx`.
   - If Jina Reader also fails, throws `UrlImportError` (`502`) with a clear Polish user-facing error message.
3. **Automatic Enrichment Flow — Thin / JS-Rendered SPA HTML (`mode: "auto"`)**:
   - Direct fetch succeeds with `200` HTML, but extracted metadata is thin: `!metadata.title || ((!metadata.content || metadata.content.length < 120) && metadata.gpxUrls.length === 0)`.
   - Importer calls Jina Reader (18s timeout) to enrich the result.
   - If Jina succeeds, merges direct + Jina metadata (`importMethod: "jina-enriched"`), preferring richer title/description/content, deduplicating `imageUrls` and `gpxUrls`, and inferring any missing telemetry; then directly fetches any detected `.gpx` URL.
   - If Jina fails during enrichment, gracefully returns the partial direct metadata (`importMethod: "direct"`) rather than failing the import.
4. **Explicit Mode Flows (`mode: "jina"` and `mode: "direct"`)**:
   - **Deep/JS mode (`mode: "jina"`)**: Admin checks the deep-mode checkbox in `UrlImporterCard` (or API caller passes `mode: "jina"`). Server validates SSRF + DNS on the target URL first, skips direct HTML fetch, calls Jina Reader directly (`importMethod: "jina-direct"`), then directly fetches any detected `.gpx` URL.
   - **Direct-only mode (`mode: "direct"`)**: API caller passes `mode: "direct"`. Server performs direct fetch only and never calls Jina Reader, even on `403`/`5xx` or thin HTML.
5. **Edge & Error Flows**:
   - SSRF-blocked URL or DNS rebinding or redirect to private IP -> immediate `400` (`SsrfBlockedError`), Jina Reader never called.
   - Direct fetch returns `200` with non-HTML content type (e.g., `application/pdf`) or `> 2 MB` -> immediate `422` (`UrlImportError`), Jina Reader never called.
   - Jina Reader returns non-2xx, invalid JSON, timeout (`18s`), or `> 2 MB` -> in `jina-fallback` or `jina-direct` mode throws `UrlImportError(502)`; in `jina-enriched` mode degrades gracefully to direct metadata.
   - Invalid `mode` value in `POST /api/import-url` -> HTTP `400` validation error.

## 5. Acceptance Criteria (Traceability Source)
- **AC-1 (Direct Fast Path — No Unnecessary Jina Call)**: Given an authenticated request with `mode: "auto"` (or omitted) to a public SSR trail URL returning rich HTML (`title` present and `content.length >= 120` or `gpxUrls.length > 0`), When `importTrailFromUrl` / `POST /api/import-url` executes, Then it returns HTTP `200` with extracted metadata and `importMethod: "direct"`, and makes zero requests to `r.jina.ai`.
- **AC-2 (Automatic Fallback on Direct Fetch Failure)**: Given `mode: "auto"` and a public URL whose direct fetch fails with HTTP `403`, `429`, `5xx`, network error, or `TimeoutError`, When `importTrailFromUrl` executes, Then it automatically requests `https://r.jina.ai/<url>` with `Accept: application/json`, `X-With-Links-Summary: true`, and `X-With-Images-Summary: true`, extracts `title`, `shortDescription`, `content`, `imageUrls`, `coverImageUrl`, `gpxUrls`, and telemetry from the JSON response, and returns `importMethod: "jina-fallback"`.
- **AC-3 (Automatic Enrichment on Thin / SPA HTML)**: Given `mode: "auto"` and a public URL returning `200` HTML with thin SPA shell content (`!title` or `content.length < 120` with no `gpxUrls`), When `importTrailFromUrl` executes, Then it invokes Jina Reader, merges enriched fields with direct metadata without losing already-extracted fields, and returns `importMethod: "jina-enriched"`. If Jina Reader fails during enrichment, Then it gracefully returns the partial direct metadata (`importMethod: "direct"`) without throwing.
- **AC-4 (Explicit `mode: "jina"` and `mode: "direct"`)**:
  - Given `mode: "jina"` for a public URL, When `importTrailFromUrl` executes, Then it validates SSRF/DNS first, skips direct HTML fetch, calls Jina Reader directly, and returns `importMethod: "jina-direct"`.
  - Given `mode: "direct"` for a public URL whose direct fetch returns `403` or thin HTML, When `importTrailFromUrl` executes, Then it never calls `r.jina.ai` (throwing `UrlImportError(502)` on `403`, or returning direct metadata on thin HTML).
- **AC-5 (SSRF & Non-HTML Invariant — Never Bypass via Jina)**:
  - Given a URL targeting `localhost`, private IPv4/IPv6, link-local metadata, non-HTTP protocol, DNS rebinding to a private IP, or a direct-fetch redirect to a private IP, When `importTrailFromUrl` executes in **any** mode (`"auto"`, `"direct"`, or `"jina"`), Then it throws `SsrfBlockedError` (HTTP `400` via API) and makes zero requests to `r.jina.ai`.
  - Given a public URL returning HTTP `200` with `content-type: application/pdf` or exceeding `2 MB` on direct fetch, When `importTrailFromUrl` executes in `mode: "auto"`, Then it throws `UrlImportError(422)` and makes zero requests to `r.jina.ai`.
- **AC-6 (GPX Direct-Only Invariant)**: Given a `.gpx` URL discovered from either direct HTML or Jina Reader (`links` summary or markdown content), When `importTrailFromUrl` fetches the GPX file, Then it always fetches the `.gpx` URL directly via `fetchSafeExternalText` (with SSRF/DNS/redirect checks, 8s timeout, 5 MB limit) and parses it via `parseGpx`, and never routes `.gpx` requests through `r.jina.ai`.
- **AC-7 (Optional `JINA_API_KEY` Header & Secret Hygiene)**: Given `JINA_API_KEY` is configured (env var or option), When Jina Reader is called, Then the outbound request includes `Authorization: Bearer <JINA_API_KEY>`. Given `JINA_API_KEY` is unset or empty, Then no `Authorization` header is sent. In all error scenarios, the API key never appears in returned error messages or API payloads.
- **AC-8 (Timeouts & Size Limits)**: Given direct fetch uses `DEFAULT_TIMEOUT_MS = 8_000` and Jina Reader uses `DEFAULT_JINA_TIMEOUT_MS = 18_000` (both overridable via `ImportUrlOptions`), When Jina Reader exceeds its timeout or `2 MB` response limit, Then it aborts cleanly with `UrlImportError` (or degrades gracefully during thin-HTML enrichment). `src/app/api/import-url/route.ts` exports `maxDuration = 45`.
- **AC-9 (API AuthZ & Request Validation)**: Given `POST /api/import-url`:
  - Unauthenticated requests receive HTTP `401`.
  - Authenticated requests with invalid JSON, missing `url`, or invalid `mode` (not `"auto" | "direct" | "jina"`) receive HTTP `400`.
  - Authenticated requests with `{ url }` (omitting `mode`) default to `mode: "auto"`.
- **AC-10 (Admin UI Deep-Mode Toggle & Feedback)**: Given `UrlImporterCard` in `/dodaj` or `/szlaki/[slug]/edytuj`, When the admin checks the Jina Reader deep-mode checkbox and clicks "Pobierz dane ze strony", Then the component sends `POST /api/import-url` with `{ url, mode: "jina" }` (or `{ url, mode: "auto" }` when unchecked), and displays the import method note in the existing `successSummary` banner when Jina Reader was used.

## 6. Data, Migration & Non-Functional Requirements
- **Data / Schema Impact**: None. No database tables, columns, or migrations are added or modified. `ImportedTrailMetadata` adds only an optional `importMethod` property (fully backward compatible).
- **Environment Configuration**: Add optional `JINA_API_KEY=""` with documentation comment to `.env.example`.
- **Performance / Reliability**:
  - Zero added latency on the primary direct fast path (`<= 8s` timeout).
  - Dedicated `18s` timeout for Jina Reader requests; `maxDuration = 45` on `src/app/api/import-url/route.ts` to prevent premature Vercel Function termination during worst-case fallback + GPX download.
  - Strict `2 MB` response cap on both direct HTML and Jina Reader JSON; `5 MB` cap on direct GPX.
  - Graceful degradation: Jina failure during thin-HTML enrichment falls back to returning partial direct metadata; GPX fetch/parse failure returns `parsedGpx: null`.
- **Observability (Logs / Metrics / Traces)**:
  - `importMethod` returned in `ImportedTrailMetadata` enables transparent UI/API visibility into whether direct fetch, Jina fallback, Jina enrichment, or direct Jina mode satisfied the request.
  - No secrets (`JINA_API_KEY`, session tokens) or raw internal stack traces are logged or returned to clients.

## 7. Open Questions
- None (all requirements and brownfield invariants are resolved from the user request and codebase).
