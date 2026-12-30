import { afterEach, describe, expect, it, vi } from "vitest";
import {
  DEFAULT_JINA_TIMEOUT_MS,
  DEFAULT_TIMEOUT_MS,
  extractTrailMetadataFromHtml,
  extractTrailMetadataFromJinaResponse,
  importTrailFromUrl,
  isThinTrailMetadata,
  mergeTrailMetadata,
  SsrfBlockedError,
  UrlImportError,
  validateSafeExternalUrl,
  type ImportedTrailMetadata,
} from "@/lib/importer/scraper";

describe("IMP-01 & IMP-02: URL Importer & SSRF protection", () => {
  it("IMP-01: extracts metadata, GPX link, and slaskie region from slaskie.travel-like HTML", () => {
    const html = `<!doctype html>
<html lang="pl">
  <head>
    <meta charset="utf-8" />
    <title>Pogoria III i IV — Pętla Rodzinna | SLASKIE.travel</title>
    <meta property="og:title" content="Trasa rowerowa z dzieckiem: Pogoria i Park Zielona" />
    <meta property="og:description" content="Spokojna trasa rowerowa wokół jezior Pogoria III i IV w Dąbrowie Górniczej." />
    <meta property="og:image" content="/media/cache/pogoria-cover.jpg" />
  </head>
  <body>
    <main>
      <h1>Trasa rowerowa z dzieckiem: Pogoria i Park Zielona</h1>
      <div class="params">
        <span>Długość: 19,8 km</span>
        <span>Przewyższenie: 44 m</span>
        <span>Poziom trudności: Łatwa</span>
        <span>Nawierzchnia: Asfalt</span>
      </div>
      <p>Pętla prowadzi wydzielonymi drogami rowerowymi wokół zbiorników wodnych oraz przez Park Zielona.</p>
      <a href="/downloads/trasa-1019753.gpx">Pobierz ślad GPX</a>
    </main>
  </body>
</html>`;

    const metadata = extractTrailMetadataFromHtml(
      html,
      "https://slaskie.travel/route/1019753",
    );

    expect(metadata.sourceUrl).toBe("https://slaskie.travel/route/1019753");
    expect(metadata.sourceName).toBe("SLASKIE.travel");
    expect(metadata.region).toBe("slaskie");
    expect(metadata.title).toBe(
      "Trasa rowerowa z dzieckiem: Pogoria i Park Zielona",
    );
    expect(metadata.shortDescription).toContain("Pogoria III i IV");
    expect(metadata.coverImageUrl).toBe(
      "https://slaskie.travel/media/cache/pogoria-cover.jpg",
    );
    expect(metadata.gpxUrl).toBe(
      "https://slaskie.travel/downloads/trasa-1019753.gpx",
    );
    expect(metadata.gpxUrls).toEqual([
      "https://slaskie.travel/downloads/trasa-1019753.gpx",
    ]);
    expect(metadata.distanceKm).toBe(19.8);
    expect(metadata.elevationGainM).toBe(44);
    expect(metadata.difficulty).toBe("easy");
    expect(metadata.surface).toBe("asphalt");
  });

  it("IMP-01: parses generic OpenGraph, JSON-LD, and relative GPX/image URLs", () => {
    const html = `<!doctype html>
<html>
  <head>
    <title>Velo Dunajec — Szlaki Polski</title>
    <meta name="description" content="Jedna z najpiękniejszych tras rowerowych w Polsce." />
    <meta property="og:site_name" content="Rowerowe Szlaki" />
    <script type="application/ld+json">
      {
        "@context": "https://schema.org",
        "@type": "Article",
        "headline": "Velo Dunajec: Czorsztyn - Stary Sącz",
        "image": ["https://cdn.example.org/dunajec.webp"]
      }
    </script>
  </head>
  <body>
    <img src="/assets/fallback-photo.png" alt="Dunajec" />
    <a data-gpx="tracks/velo-dunajec.gpx?v=2">GPX</a>
  </body>
</html>`;

    const metadata = extractTrailMetadataFromHtml(
      html,
      "https://example.org/trasy/velo-dunajec",
    );

    expect(metadata.region).toBeNull();
    expect(metadata.sourceName).toBe("Rowerowe Szlaki");
    expect(metadata.title).toBe("Velo Dunajec: Czorsztyn - Stary Sącz");
    expect(metadata.shortDescription).toBe(
      "Jedna z najpiękniejszych tras rowerowych w Polsce.",
    );
    expect(metadata.coverImageUrl).toBe("https://cdn.example.org/dunajec.webp");
    expect(metadata.imageUrls).toContain(
      "https://example.org/assets/fallback-photo.png",
    );
    expect(metadata.gpxUrl).toBe(
      "https://example.org/trasy/tracks/velo-dunajec.gpx?v=2",
    );
  });

  it("IMP-02: blocks localhost, loopback, link-local metadata, private IPv4/IPv6 ranges, and non-HTTP protocols", () => {
    const blockedUrls = [
      "http://localhost",
      "http://localhost:3000/api/trails",
      "http://api.localhost/secret",
      "http://printer.local",
      "http://metadata.google.internal/computeMetadata/v1/",
      "http://127.0.0.1",
      "http://127.0.1.1:8080",
      "http://169.254.169.254/latest/meta-data/",
      "http://10.0.0.1/admin",
      "http://172.16.0.5/",
      "http://172.31.255.254/",
      "http://192.168.1.1/",
      "http://0.0.0.0/",
      "http://[::1]/",
      "http://[fe80::1]/",
      "http://[fc00::1]/",
      "http://[fd12:3456::1]/",
      "http://[::ffff:127.0.0.1]/",
      "file:///etc/passwd",
      "ftp://example.org/file.gpx",
      "javascript:alert(1)",
    ];

    for (const url of blockedUrls) {
      expect(() => validateSafeExternalUrl(url)).toThrow(SsrfBlockedError);
    }

    expect(
      validateSafeExternalUrl("https://slaskie.travel/route/1019753").hostname,
    ).toBe("slaskie.travel");
    expect(validateSafeExternalUrl("http://172.32.0.1/public").hostname).toBe(
      "172.32.0.1",
    );
  });

  it("IMP-02: blocks DNS rebinding to private IP and SSRF redirects in importTrailFromUrl", async () => {
    await expect(
      importTrailFromUrl("https://evil-rebind.example.com/route", {
        resolveDns: async () => [{ address: "127.0.0.1", family: 4 }],
      }),
    ).rejects.toThrow(SsrfBlockedError);

    await expect(
      importTrailFromUrl("https://public.example.com/start", {
        resolveDns: async () => [{ address: "93.184.216.34", family: 4 }],
        fetchFn: async () =>
          new Response(null, {
            status: 302,
            headers: { location: "http://169.254.169.254/latest/meta-data/" },
          }),
      }),
    ).rejects.toThrow(SsrfBlockedError);

    await expect(
      importTrailFromUrl("https://public.example.com/pdf", {
        resolveDns: async () => [{ address: "93.184.216.34", family: 4 }],
        fetchFn: async () =>
          new Response("PDF", {
            status: 200,
            headers: { "content-type": "application/pdf" },
          }),
      }),
    ).rejects.toThrow(UrlImportError);

    const okResult = await importTrailFromUrl(
      "https://slaskie.travel/route/1019753",
      {
        resolveDns: async () => [{ address: "93.184.216.34", family: 4 }],
        fetchFn: async () =>
          new Response(
            `<html><head><meta property="og:title" content="Pogoria Test" /></head></html>`,
            {
              status: 200,
              headers: { "content-type": "text/html; charset=utf-8" },
            },
          ),
      },
    );

    expect(okResult.title).toBe("Pogoria Test");
    expect(okResult.region).toBe("slaskie");
    expect(okResult.parsedGpx).toBeNull();
  });

  it("IMP-03: auto-fetches and parses GPX when gpxUrl is found under SSRF protection", async () => {
    const sampleGpx = `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" xmlns="http://www.topografix.com/GPX/1/1">
  <trk>
    <name>Pogoria Loop</name>
    <trkseg>
      <trkpt lat="50.3510" lon="19.1910"><ele>260</ele></trkpt>
      <trkpt lat="50.3620" lon="19.2050"><ele>275</ele></trkpt>
      <trkpt lat="50.3550" lon="19.2210"><ele>268</ele></trkpt>
      <trkpt lat="50.3511" lon="19.1911"><ele>261</ele></trkpt>
    </trkseg>
  </trk>
</gpx>`;

    const requestedUrls: string[] = [];
    const result = await importTrailFromUrl(
      "https://slaskie.travel/route/1019753",
      {
        resolveDns: async () => [{ address: "93.184.216.34", family: 4 }],
        fetchFn: async (input) => {
          const url = String(input);
          requestedUrls.push(url);
          if (url.includes("/download/route/gpx/1019753")) {
            return new Response(sampleGpx, {
              status: 200,
              headers: { "content-type": "application/gpx+xml" },
            });
          }
          return new Response(
            `<html><head><meta property="og:title" content="Pogoria GPX" /></head><body><a href="/download/route/gpx/1019753">GPX</a></body></html>`,
            {
              status: 200,
              headers: { "content-type": "text/html; charset=utf-8" },
            },
          );
        },
      },
    );

    expect(requestedUrls).toEqual([
      "https://slaskie.travel/route/1019753",
      "https://slaskie.travel/download/route/gpx/1019753",
    ]);
    expect(result.title).toBe("Pogoria GPX");
    expect(result.gpxUrl).toBe(
      "https://slaskie.travel/download/route/gpx/1019753",
    );
    expect(result.parsedGpx).not.toBeNull();
    expect(result.parsedGpx?.routePoints).toHaveLength(4);
    expect(result.parsedGpx?.distanceKm).toBeGreaterThan(0);
    expect(result.parsedGpx?.elevationGainM).toBe(15);
    expect(result.parsedGpx?.isLoop).toBe(true);
    expect(result.parsedGpx?.bounds).toEqual({
      north: 50.362,
      south: 50.351,
      east: 19.221,
      west: 19.191,
    });
  });

  it("IMP-03: returns parsedGpx: null without failing import on GPX SSRF block, 404, malformed XML, or >5MB size", async () => {
    const publicDns = async () => [{ address: "93.184.216.34", family: 4 }];

    // 1. GPX link pointing to private IP (SSRF blocked)
    const ssrfGpxResult = await importTrailFromUrl(
      "https://example.org/trasy/ssrf-gpx",
      {
        resolveDns: publicDns,
        fetchFn: async (input) => {
          const url = String(input);
          if (url.includes("127.0.0.1")) {
            throw new Error("Should not fetch private IP GPX");
          }
          return new Response(
            `<html><head><title>Szlak SSRF Test</title></head><body><a href="http://127.0.0.1/secret.gpx">GPX</a></body></html>`,
            { status: 200, headers: { "content-type": "text/html" } },
          );
        },
      },
    );
    expect(ssrfGpxResult.title).toBe("Szlak SSRF Test");
    expect(ssrfGpxResult.parsedGpx).toBeNull();

    // 2. GPX redirect to AWS metadata endpoint
    const redirectSsrfResult = await importTrailFromUrl(
      "https://example.org/trasy/redirect-gpx",
      {
        resolveDns: publicDns,
        fetchFn: async (input) => {
          const url = String(input);
          if (url.endsWith(".gpx")) {
            return new Response(null, {
              status: 302,
              headers: {
                location: "http://169.254.169.254/latest/meta-data/",
              },
            });
          }
          return new Response(
            `<html><head><title>Szlak Redirect</title></head><body><a href="/track.gpx">GPX</a></body></html>`,
            { status: 200, headers: { "content-type": "text/html" } },
          );
        },
      },
    );
    expect(redirectSsrfResult.title).toBe("Szlak Redirect");
    expect(redirectSsrfResult.parsedGpx).toBeNull();

    // 3. GPX 404
    const notFoundResult = await importTrailFromUrl(
      "https://example.org/trasy/404-gpx",
      {
        resolveDns: publicDns,
        fetchFn: async (input) => {
          if (String(input).endsWith(".gpx")) {
            return new Response("Not Found", { status: 404 });
          }
          return new Response(
            `<html><head><title>Szlak 404</title></head><body><a href="/missing.gpx">GPX</a></body></html>`,
            { status: 200, headers: { "content-type": "text/html" } },
          );
        },
      },
    );
    expect(notFoundResult.title).toBe("Szlak 404");
    expect(notFoundResult.parsedGpx).toBeNull();

    // 4. Malformed GPX XML
    const malformedResult = await importTrailFromUrl(
      "https://example.org/trasy/bad-xml",
      {
        resolveDns: publicDns,
        fetchFn: async (input) => {
          if (String(input).endsWith(".gpx")) {
            return new Response("<gpx><broken>", {
              status: 200,
              headers: { "content-type": "application/gpx+xml" },
            });
          }
          return new Response(
            `<html><head><title>Szlak Bad XML</title></head><body><a href="/bad.gpx">GPX</a></body></html>`,
            { status: 200, headers: { "content-type": "text/html" } },
          );
        },
      },
    );
    expect(malformedResult.title).toBe("Szlak Bad XML");
    expect(malformedResult.parsedGpx).toBeNull();

    // 5. Oversize GPX (> 5 MB declared content-length)
    const oversizeResult = await importTrailFromUrl(
      "https://example.org/trasy/huge-gpx",
      {
        resolveDns: publicDns,
        fetchFn: async (input) => {
          if (String(input).endsWith(".gpx")) {
            return new Response("<gpx></gpx>", {
              status: 200,
              headers: {
                "content-type": "application/gpx+xml",
                "content-length": String(6 * 1024 * 1024),
              },
            });
          }
          return new Response(
            `<html><head><title>Szlak Huge</title></head><body><a href="/huge.gpx">GPX</a></body></html>`,
            { status: 200, headers: { "content-type": "text/html" } },
          );
        },
      },
    );
    expect(oversizeResult.title).toBe("Szlak Huge");
    expect(oversizeResult.parsedGpx).toBeNull();
  });
});

describe("Hybrid Jina AI Reader fallback & enrichment (AC-1..AC-8)", () => {
  const publicDns = async () => [{ address: "93.184.216.34", family: 4 }];
  const originalJinaKey = process.env.JINA_API_KEY;

  const sampleGpx = `<?xml version="1.0" encoding="UTF-8"?>
<gpx version="1.1" xmlns="http://www.topografix.com/GPX/1/1">
  <trk>
    <name>SPA Trail</name>
    <trkseg>
      <trkpt lat="50.1000" lon="19.1000"><ele>300</ele></trkpt>
      <trkpt lat="50.1100" lon="19.1200"><ele>320</ele></trkpt>
      <trkpt lat="50.1200" lon="19.1300"><ele>310</ele></trkpt>
    </trkseg>
  </trk>
</gpx>`;

  const sampleJinaJson = (overrides?: Record<string, unknown>) =>
    JSON.stringify({
      code: 200,
      status: 20000,
      data: {
        title: "Szlak Orlich Gniazd | SLASKIE.travel",
        description:
          "Malowniczy szlak rowerowy przez Jurę Krakowsko-Częstochowską z licznymi zamkami i punktami widokowymi.",
        url: "https://slaskie.travel/route/987654",
        content: [
          "# Szlak Orlich Gniazd",
          "",
          "Długość: 185,5 km. Przewyższenie: 1420 m. Poziom trudności: średni. Nawierzchnia: mieszana.",
          "",
          "Trasa prowadzi przez najciekawsze wapienne ostańce, rezerwaty przyrody oraz historyczne ruiny średniowiecznych warowni.",
          "",
          "![Widok na zamek](https://cdn.slaskie.travel/images/zamek.jpg)",
          "[Pobierz GPX](https://cdn.slaskie.travel/tracks/orle-gniazda.gpx)",
        ].join("\n"),
        metadata: {
          "og:image": "https://cdn.slaskie.travel/images/og-orle.jpg",
          "og:site_name": "SLASKIE.travel",
        },
        links: {
          "Ślad GPX": "https://cdn.slaskie.travel/tracks/orle-gniazda.gpx",
          "Niebezpieczny": "javascript:alert(1)",
          "Strona główna": "https://slaskie.travel/",
        },
        images: {
          "Panorama": "https://cdn.slaskie.travel/images/panorama.jpg",
          "Logo": "https://cdn.slaskie.travel/assets/site-logo.png",
          "Inline": "data:image/png;base64,AAAA",
        },
        ...overrides,
      },
    });

  afterEach(() => {
    vi.restoreAllMocks();
    if (originalJinaKey === undefined) {
      delete process.env.JINA_API_KEY;
    } else {
      process.env.JINA_API_KEY = originalJinaKey;
    }
  });

  function readHeader(
    init: RequestInit | undefined,
    name: string,
  ): string | undefined {
    if (!init?.headers) return undefined;
    return new Headers(init.headers).get(name) ?? undefined;
  }

  function makeTimeoutError(message = "Timed out"): Error {
    const error = new Error(message);
    error.name = "TimeoutError";
    return error;
  }

  it("exports expected default timeout constants", () => {
    expect(DEFAULT_TIMEOUT_MS).toBe(8_000);
    expect(DEFAULT_JINA_TIMEOUT_MS).toBe(18_000);
  });

  it("AC-1: uses direct fast path with zero r.jina.ai calls when SSR HTML is rich", async () => {
    const richParagraph =
      "Rozbudowany opis trasy rowerowej prowadzącej przez malownicze tereny leśne, doliny rzeczne i spokojne drogi asfaltowe bez ruchu samochodowego.";
    const requestedUrls: string[] = [];

    const result = await importTrailFromUrl("https://example.org/trasa-rich", {
      resolveDns: publicDns,
      fetchFn: async (input) => {
        requestedUrls.push(String(input));
        return new Response(
          `<html><head><title>Leśna Pętla</title></head><body><p>${richParagraph}</p></body></html>`,
          {
            status: 200,
            headers: { "content-type": "text/html; charset=utf-8" },
          },
        );
      },
    });

    expect(requestedUrls).toEqual(["https://example.org/trasa-rich"]);
    expect(result.importMethod).toBe("direct");
    expect(result.title).toBe("Leśna Pętla");
    expect(result.content).toContain(richParagraph);
  });

  it.each([
    ["HTTP 403", async () => new Response("Forbidden", { status: 403 })],
    ["HTTP 429", async () => new Response("Rate limit", { status: 429 })],
    ["HTTP 500", async () => new Response("Server error", { status: 500 })],
    ["HTTP 503", async () => new Response("Unavailable", { status: 503 })],
    [
      "TimeoutError",
      async () => {
        throw makeTimeoutError();
      },
    ],
    [
      "network error",
      async () => {
        throw new TypeError("fetch failed");
      },
    ],
  ])(
    "AC-2 & AC-6: falls back to Jina Reader on direct %s and fetches discovered GPX directly",
    async (_label, directHandler) => {
      delete process.env.JINA_API_KEY;
      const calls: Array<{ url: string; init?: RequestInit }> = [];

      const result = await importTrailFromUrl(
        "https://slaskie.travel/route/987654?lang=pl",
        {
          resolveDns: publicDns,
          fetchFn: async (input, init) => {
            const url = String(input);
            calls.push({ url, init });
            if (url.startsWith("https://r.jina.ai/")) {
              return new Response(sampleJinaJson(), {
                status: 200,
                headers: { "content-type": "application/json" },
              });
            }
            if (url.endsWith(".gpx")) {
              return new Response(sampleGpx, {
                status: 200,
                headers: { "content-type": "application/gpx+xml" },
              });
            }
            return directHandler();
          },
        },
      );

      expect(calls.map((c) => c.url)).toEqual([
        "https://slaskie.travel/route/987654?lang=pl",
        "https://r.jina.ai/https://slaskie.travel/route/987654?lang=pl",
        "https://cdn.slaskie.travel/tracks/orle-gniazda.gpx",
      ]);

      const jinaCall = calls[1];
      expect(readHeader(jinaCall?.init, "accept")).toBe("application/json");
      expect(readHeader(jinaCall?.init, "x-with-links-summary")).toBe("true");
      expect(readHeader(jinaCall?.init, "x-with-images-summary")).toBe("true");
      expect(readHeader(jinaCall?.init, "authorization")).toBeUndefined();

      expect(result.importMethod).toBe("jina-fallback");
      expect(result.sourceName).toBe("SLASKIE.travel");
      expect(result.region).toBe("slaskie");
      expect(result.title).toBe("Szlak Orlich Gniazd");
      expect(result.shortDescription).toContain("Jurę");
      expect(result.coverImageUrl).toBe(
        "https://cdn.slaskie.travel/images/og-orle.jpg",
      );
      expect(result.imageUrls).toEqual([
        "https://cdn.slaskie.travel/images/og-orle.jpg",
        "https://cdn.slaskie.travel/images/panorama.jpg",
        "https://cdn.slaskie.travel/images/zamek.jpg",
      ]);
      expect(result.gpxUrl).toBe(
        "https://cdn.slaskie.travel/tracks/orle-gniazda.gpx",
      );
      expect(result.distanceKm).toBe(185.5);
      expect(result.elevationGainM).toBe(1420);
      expect(result.difficulty).toBe("moderate");
      expect(result.surface).toBe("mixed");
      expect(result.parsedGpx).not.toBeNull();
      expect(result.parsedGpx?.routePoints).toHaveLength(3);
    },
  );

  it("AC-3: enriches thin SPA HTML via Jina Reader without losing direct metadata", async () => {
    const requestedUrls: string[] = [];

    const result = await importTrailFromUrl("https://spa.example.org/route/1", {
      resolveDns: publicDns,
      fetchFn: async (input) => {
        const url = String(input);
        requestedUrls.push(url);
        if (url.startsWith("https://r.jina.ai/")) {
          return new Response(
            JSON.stringify({
              code: 200,
              status: 20000,
              data: {
                title: "Szlak Beskidzki — Pełna nazwa",
                description:
                  "Szczegółowy opis trasy rowerowej wyrenderowany w aplikacji SPA z pięknymi panoramami górskimi.",
                content:
                  "Długość: 42 km. Przewyższenie: 650 m. Poziom trudności: trudna. Nawierzchnia: szutrowa. Trasa prowadzi grzbietami górskimi przez polany widokowe.",
                images: { Hero: "https://spa.example.org/hero.jpg" },
                links: { GPX: "https://spa.example.org/beskid.gpx" },
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.endsWith(".gpx")) {
          return new Response(sampleGpx, {
            status: 200,
            headers: { "content-type": "application/gpx+xml" },
          });
        }
        return new Response(
          `<html><head><title>App</title><meta property="og:image" content="https://spa.example.org/direct-cover.jpg" /><meta property="og:site_name" content="SPA Portal" /></head><body><div id="root"></div></body></html>`,
          { status: 200, headers: { "content-type": "text/html" } },
        );
      },
    });

    expect(requestedUrls).toEqual([
      "https://spa.example.org/route/1",
      "https://r.jina.ai/https://spa.example.org/route/1",
      "https://spa.example.org/beskid.gpx",
    ]);
    expect(result.importMethod).toBe("jina-enriched");
    expect(result.sourceName).toBe("SPA Portal");
    expect(result.title).toBe("Szlak Beskidzki — Pełna nazwa");
    expect(result.coverImageUrl).toBe(
      "https://spa.example.org/direct-cover.jpg",
    );
    expect(result.imageUrls).toEqual([
      "https://spa.example.org/direct-cover.jpg",
      "https://spa.example.org/hero.jpg",
    ]);
    expect(result.distanceKm).toBe(42);
    expect(result.parsedGpx).not.toBeNull();
  });

  it("AC-3: degrades gracefully to partial direct metadata when Jina fails during enrichment", async () => {
    const result = await importTrailFromUrl("https://spa.example.org/thin", {
      resolveDns: publicDns,
      fetchFn: async (input) => {
        if (String(input).startsWith("https://r.jina.ai/")) {
          return new Response("Bad Gateway", { status: 502 });
        }
        return new Response(
          `<html><head><title>SPA Shell</title></head><body><div id="root"></div></body></html>`,
          { status: 200, headers: { "content-type": "text/html" } },
        );
      },
    });

    expect(result.importMethod).toBe("direct");
    expect(result.title).toBe("SPA Shell");
    expect(result.parsedGpx).toBeNull();
  });

  it("AC-3 & AC-5: does not swallow SsrfBlockedError if Jina redirects to a private IP during enrichment", async () => {
    await expect(
      importTrailFromUrl("https://spa.example.org/thin-ssrf", {
        resolveDns: publicDns,
        fetchFn: async (input) => {
          if (String(input).startsWith("https://r.jina.ai/")) {
            return new Response(null, {
              status: 302,
              headers: { location: "http://169.254.169.254/latest/meta-data/" },
            });
          }
          return new Response(
            `<html><head><title>SPA Shell</title></head><body><div id="root"></div></body></html>`,
            { status: 200, headers: { "content-type": "text/html" } },
          );
        },
      }),
    ).rejects.toThrow(SsrfBlockedError);
  });

  it("AC-4: supports explicit mode 'jina' (skips direct fetch) and explicit mode 'direct' (never calls Jina)", async () => {
    const jinaModeCalls: string[] = [];
    const jinaResult = await importTrailFromUrl(
      "https://example.org/dynamic-trail",
      {
        mode: "jina",
        resolveDns: publicDns,
        fetchFn: async (input) => {
          const url = String(input);
          jinaModeCalls.push(url);
          if (url.startsWith("https://r.jina.ai/")) {
            return new Response(sampleJinaJson({ links: {} }), {
              status: 200,
              headers: { "content-type": "application/json" },
            });
          }
          return new Response(sampleGpx, {
            status: 200,
            headers: { "content-type": "application/gpx+xml" },
          });
        },
      },
    );

    expect(jinaModeCalls[0]).toBe(
      "https://r.jina.ai/https://example.org/dynamic-trail",
    );
    expect(jinaModeCalls).not.toContain("https://example.org/dynamic-trail");
    expect(jinaResult.importMethod).toBe("jina-direct");

    const directErrorCalls: string[] = [];
    await expect(
      importTrailFromUrl("https://waf.example.org/blocked", {
        mode: "direct",
        resolveDns: publicDns,
        fetchFn: async (input) => {
          directErrorCalls.push(String(input));
          return new Response("Forbidden", { status: 403 });
        },
      }),
    ).rejects.toMatchObject({ statusCode: 502 });
    expect(directErrorCalls).toEqual(["https://waf.example.org/blocked"]);

    const directThinCalls: string[] = [];
    const directThin = await importTrailFromUrl(
      "https://spa.example.org/shell",
      {
        mode: "direct",
        resolveDns: publicDns,
        fetchFn: async (input) => {
          directThinCalls.push(String(input));
          return new Response(
            `<html><head><title>Thin</title></head><body></body></html>`,
            { status: 200, headers: { "content-type": "text/html" } },
          );
        },
      },
    );
    expect(directThinCalls).toEqual(["https://spa.example.org/shell"]);
    expect(directThin.importMethod).toBe("direct");
  });

  it("AC-5: never calls Jina Reader on SSRF, DNS failure, redirect to private IP, 404, non-HTML 422, or oversize 422", async () => {
    const fetchSpy = vi.fn<typeof fetch>(async () => {
      throw new Error("Should not call fetch");
    });

    for (const mode of ["auto", "direct", "jina"] as const) {
      await expect(
        importTrailFromUrl("http://127.0.0.1/admin", {
          mode,
          resolveDns: publicDns,
          fetchFn: fetchSpy,
        }),
      ).rejects.toThrow(SsrfBlockedError);

      await expect(
        importTrailFromUrl("https://rebind.example.org/route", {
          mode,
          resolveDns: async () => [{ address: "10.0.0.5", family: 4 }],
          fetchFn: fetchSpy,
        }),
      ).rejects.toThrow(SsrfBlockedError);

      await expect(
        importTrailFromUrl("https://dnsfail.example.org/route", {
          mode,
          resolveDns: async () => {
            throw new Error("ENOTFOUND");
          },
          fetchFn: fetchSpy,
        }),
      ).rejects.toMatchObject({ statusCode: 502 });
    }
    expect(fetchSpy).not.toHaveBeenCalled();

    // Direct 302 redirect to private IP
    const redirectCalls: string[] = [];
    await expect(
      importTrailFromUrl("https://public.example.org/redirect", {
        mode: "auto",
        resolveDns: publicDns,
        fetchFn: async (input) => {
          redirectCalls.push(String(input));
          return new Response(null, {
            status: 302,
            headers: { location: "http://169.254.169.254/latest/meta-data/" },
          });
        },
      }),
    ).rejects.toThrow(SsrfBlockedError);
    expect(redirectCalls).toEqual(["https://public.example.org/redirect"]);

    // Direct 404
    const notFoundCalls: string[] = [];
    await expect(
      importTrailFromUrl("https://public.example.org/missing", {
        mode: "auto",
        resolveDns: publicDns,
        fetchFn: async (input) => {
          notFoundCalls.push(String(input));
          return new Response("Not Found", { status: 404 });
        },
      }),
    ).rejects.toMatchObject({ statusCode: 502 });
    expect(notFoundCalls).toEqual(["https://public.example.org/missing"]);

    // Direct 200 non-HTML (PDF) -> 422
    const pdfCalls: string[] = [];
    await expect(
      importTrailFromUrl("https://public.example.org/map.pdf", {
        mode: "auto",
        resolveDns: publicDns,
        fetchFn: async (input) => {
          pdfCalls.push(String(input));
          return new Response("%PDF", {
            status: 200,
            headers: { "content-type": "application/pdf" },
          });
        },
      }),
    ).rejects.toMatchObject({ statusCode: 422 });
    expect(pdfCalls).toEqual(["https://public.example.org/map.pdf"]);

    // Direct 200 oversize HTML (> 2 MB) -> 422
    const oversizeCalls: string[] = [];
    await expect(
      importTrailFromUrl("https://public.example.org/huge.html", {
        mode: "auto",
        resolveDns: publicDns,
        fetchFn: async (input) => {
          oversizeCalls.push(String(input));
          return new Response("<html></html>", {
            status: 200,
            headers: {
              "content-type": "text/html",
              "content-length": String(3 * 1024 * 1024),
            },
          });
        },
      }),
    ).rejects.toMatchObject({ statusCode: 422 });
    expect(oversizeCalls).toEqual(["https://public.example.org/huge.html"]);

    // Private jinaBaseUrl rejected via SSRF check
    await expect(
      importTrailFromUrl("https://public.example.org/trail", {
        mode: "jina",
        jinaBaseUrl: "http://127.0.0.1:9999/",
        resolveDns: publicDns,
        fetchFn: fetchSpy,
      }),
    ).rejects.toThrow(SsrfBlockedError);
  });

  it("AC-7: attaches optional Authorization header from env/option, strips it on cross-origin redirects, and never leaks key in errors", async () => {
    const secretKey = "jina_super_secret_test_key_12345";
    process.env.JINA_API_KEY = secretKey;

    const seenAuthHeaders: Array<{ url: string; auth: string | undefined }> = [];
    await importTrailFromUrl("https://example.org/redirected-jina", {
      mode: "jina",
      resolveDns: publicDns,
      fetchFn: async (input, init) => {
        const url = String(input);
        seenAuthHeaders.push({
          url,
          auth: readHeader(init, "authorization"),
        });
        if (url.startsWith("https://r.jina.ai/https://")) {
          return new Response(null, {
            status: 302,
            headers: { location: "https://r.jina.ai/cached/abc" },
          });
        }
        if (url === "https://r.jina.ai/cached/abc") {
          return new Response(null, {
            status: 302,
            headers: { location: "https://cdn-other.example.net/payload.json" },
          });
        }
        return new Response(sampleJinaJson({ links: {} }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });

    expect(seenAuthHeaders).toEqual([
      {
        url: "https://r.jina.ai/https://example.org/redirected-jina",
        auth: `Bearer ${secretKey}`,
      },
      {
        url: "https://r.jina.ai/cached/abc",
        auth: `Bearer ${secretKey}`,
      },
      {
        url: "https://cdn-other.example.net/payload.json",
        auth: undefined,
      },
      {
        url: "https://cdn.slaskie.travel/tracks/orle-gniazda.gpx",
        auth: undefined,
      },
    ]);

    // Option empty string suppresses env var
    let suppressedAuth: string | undefined = "sentinel";
    await importTrailFromUrl("https://example.org/no-auth", {
      mode: "jina",
      jinaApiKey: "",
      resolveDns: publicDns,
      fetchFn: async (_input, init) => {
        suppressedAuth = readHeader(init, "authorization");
        return new Response(sampleJinaJson({ links: {} }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });
    expect(suppressedAuth).toBeUndefined();

    // Error messages never contain JINA_API_KEY
    const httpError = await importTrailFromUrl(
      "https://example.org/leak-check",
      {
        mode: "jina",
        jinaApiKey: secretKey,
        resolveDns: publicDns,
        fetchFn: async () =>
          new Response(`Upstream error mentioning ${secretKey}`, {
            status: 502,
          }),
      },
    ).catch((err: unknown) => err);
    expect(httpError).toBeInstanceOf(UrlImportError);
    expect((httpError as Error).message).not.toContain(secretKey);

    const networkError = await importTrailFromUrl(
      "https://example.org/leak-check-2",
      {
        mode: "jina",
        jinaApiKey: secretKey,
        resolveDns: publicDns,
        fetchFn: async () => {
          throw new Error(`Socket failed with ${secretKey}`);
        },
      },
    ).catch((err: unknown) => err);
    expect(networkError).toBeInstanceOf(UrlImportError);
    expect((networkError as Error).message).not.toContain(secretKey);
  });

  it("AC-8: enforces direct 8s and Jina 18s timeouts and rejects Jina responses > 2 MB with status 502", async () => {
    const timeoutSpy = vi.spyOn(AbortSignal, "timeout");

    await importTrailFromUrl("https://example.org/timeout-check", {
      mode: "auto",
      resolveDns: publicDns,
      fetchFn: async (input) => {
        if (String(input).startsWith("https://r.jina.ai/")) {
          return new Response(sampleJinaJson({ links: {} }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response("Forbidden", { status: 403 });
      },
    });

    expect(timeoutSpy).toHaveBeenNthCalledWith(1, 8_000);
    expect(timeoutSpy).toHaveBeenNthCalledWith(2, 18_000);

    // Oversize Jina response (declared content-length > 2 MB) -> 502
    await expect(
      importTrailFromUrl("https://example.org/huge-jina", {
        mode: "jina",
        resolveDns: publicDns,
        fetchFn: async () =>
          new Response("{}", {
            status: 200,
            headers: {
              "content-type": "application/json",
              "content-length": String(3 * 1024 * 1024),
            },
          }),
      }),
    ).rejects.toMatchObject({ statusCode: 502 });

    // Oversize Jina response (streamed body > 2 MB without content-length) -> 502
    const chunk = new Uint8Array(1024 * 1024); // 1 MB
    await expect(
      importTrailFromUrl("https://example.org/huge-jina-stream", {
        mode: "jina",
        resolveDns: publicDns,
        fetchFn: async () =>
          new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(chunk);
                controller.enqueue(chunk);
                controller.enqueue(new Uint8Array(1));
                controller.close();
              },
            }),
            {
              status: 200,
              headers: { "content-type": "application/json" },
            },
          ),
      }),
    ).rejects.toMatchObject({ statusCode: 502 });

    // Timeout on Jina -> 502 with 18s message
    await expect(
      importTrailFromUrl("https://example.org/slow-jina", {
        mode: "jina",
        resolveDns: publicDns,
        fetchFn: async () => {
          throw makeTimeoutError();
        },
      }),
    ).rejects.toMatchObject({
      statusCode: 502,
      message: expect.stringContaining("18s"),
    });
  });

  it("parses Jina JSON edge cases (array links/images, metadata OG fallback, invalid JSON, code >= 400)", () => {
    const arrayParsed = extractTrailMetadataFromJinaResponse(
      JSON.stringify({
        code: 200,
        data: {
          metadata: {
            "OG:Title": "Jura Północna",
            "og:description":
              "Szlak rowerowy biegnący przez malownicze wzgórza wapienne i lasy bukowe północnej Jury.",
            "twitter:image": "/img/jura-cover.webp",
          },
          content: "Krótki wstęp.\n\n![Widok](https://cdn.example.org/a.jpg \"A\")\n[Ślad](tracks/jura.gpx?v=1)",
          links: [
            "https://cdn.example.org/extra.gpx",
            { text: "Bad", href: "javascript:void(0)" },
            { text: "Not GPX", url: "https://cdn.example.org/about.html" },
          ],
          images: [
            "https://cdn.example.org/b.jpg",
            { alt: "Logo", src: "https://cdn.example.org/logo.svg" },
            { alt: "View", url: "https://cdn.example.org/view.jpg" },
          ],
        },
      }),
      "https://example.org/trasy/jura",
    );

    expect(arrayParsed.title).toBe("Jura Północna");
    expect(arrayParsed.coverImageUrl).toBe(
      "https://example.org/img/jura-cover.webp",
    );
    expect(arrayParsed.imageUrls).toEqual([
      "https://example.org/img/jura-cover.webp",
      "https://cdn.example.org/b.jpg",
      "https://cdn.example.org/view.jpg",
      "https://cdn.example.org/a.jpg",
    ]);
    expect(arrayParsed.gpxUrls).toEqual([
      "https://cdn.example.org/extra.gpx",
      "https://example.org/trasy/tracks/jura.gpx?v=1",
    ]);

    expect(() =>
      extractTrailMetadataFromJinaResponse("{not-json", "https://example.org"),
    ).toThrow(UrlImportError);
    expect(() =>
      extractTrailMetadataFromJinaResponse(
        JSON.stringify({ code: 429, data: {} }),
        "https://example.org",
      ),
    ).toThrow(UrlImportError);
    expect(() =>
      extractTrailMetadataFromJinaResponse(
        JSON.stringify({ ok: true }),
        "https://example.org",
      ),
    ).toThrow(UrlImportError);
  });

  it("evaluates isThinTrailMetadata and mergeTrailMetadata deterministically", () => {
    const base: ImportedTrailMetadata = {
      sourceUrl: "https://example.org/trail",
      sourceName: "Portal",
      title: "App",
      shortDescription: null,
      content: "Krótko",
      coverImageUrl: "https://example.org/a.jpg",
      imageUrls: ["https://example.org/a.jpg"],
      gpxUrl: null,
      gpxUrls: [],
      region: null,
      distanceKm: null,
      elevationGainM: null,
      difficulty: null,
      surface: null,
      parsedGpx: null,
    };

    expect(isThinTrailMetadata(base)).toBe(true);
    expect(isThinTrailMetadata({ ...base, title: null, content: "x".repeat(200) })).toBe(true);
    expect(isThinTrailMetadata({ ...base, gpxUrls: ["https://example.org/t.gpx"] })).toBe(false);
    expect(isThinTrailMetadata({ ...base, content: "x".repeat(120) })).toBe(false);

    const enriched = mergeTrailMetadata(base, {
      ...base,
      sourceName: "Other",
      title: "Szlak Nadwiślański",
      shortDescription: "Opis z Jina",
      content: "Pełny opis trasy rowerowej nad Wisłą.",
      coverImageUrl: "https://example.org/b.jpg",
      imageUrls: ["https://example.org/a.jpg", "https://example.org/b.jpg"],
      gpxUrl: "https://example.org/w.gpx",
      gpxUrls: ["https://example.org/w.gpx"],
      region: "slaskie",
      distanceKm: 55,
      elevationGainM: 300,
      difficulty: "easy",
      surface: "asphalt",
    });

    expect(enriched.sourceName).toBe("Portal");
    expect(enriched.title).toBe("Szlak Nadwiślański");
    expect(enriched.coverImageUrl).toBe("https://example.org/a.jpg");
    expect(enriched.imageUrls).toEqual([
      "https://example.org/a.jpg",
      "https://example.org/b.jpg",
    ]);
    expect(enriched.gpxUrl).toBe("https://example.org/w.gpx");
    expect(enriched.region).toBe("slaskie");
    expect(enriched.distanceKm).toBe(55);
    expect(enriched.importMethod).toBe("jina-enriched");
  });
});
