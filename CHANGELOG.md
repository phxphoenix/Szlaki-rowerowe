# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added
- **Hybrid Jina AI Reader Fallback & Enrichment (`jina-reader-fallback`)** *(SemVer Minor — `0.1.0` -> `0.2.0` candidate)*:
  - Added hybrid direct-first + Jina AI Reader (`https://r.jina.ai/`) fallback and thin-SPA enrichment in `src/lib/importer/scraper.ts` (`mode: "auto" | "direct" | "jina"`, `importMethod: "direct" | "jina-fallback" | "jina-enriched" | "jina-direct"`, `DEFAULT_JINA_TIMEOUT_MS = 18_000`).
  - Added Zod-validated `mode` parameter (default `"auto"`), `export const maxDuration = 45` for Vercel Fluid Compute headroom, and secret-safe structured JSON logging (`requestId`, `targetOrigin`, `importMethod`, `statusCode`, `durationMs`) to `POST /api/import-url`.
  - Added deep/JS mode checkbox (`Tryb głęboki (Jina Reader / strony JS)`) and localized import-method status notes in `src/components/forms/UrlImporterCard.tsx`.
  - Documented optional server-only `JINA_API_KEY` environment variable in `.env.example`.
  - Added specification (`docs/specs/jina-reader-fallback.md`), ADR (`docs/adr/0001-hybrid-jina-reader-fallback.md`), and operational runbook (`docs/runbooks/jina-reader-fallback.md`).

### Security
- Enforced SSRF and DNS pre-flight checks (`validateSafeExternalUrl` + `assertSafeResolvedHost`) prior to any direct or Jina Reader dispatch across all modes, with no fallback on `SsrfBlockedError`, DNS errors, HTTP `400`/`404`, or `422` non-HTML/oversize direct responses.
- Stripped `Authorization` headers across cross-origin or protocol-downgrading redirects and kept `.gpx` file downloads strictly direct via `fetchSafeExternalText` (never routed through `r.jina.ai`).
