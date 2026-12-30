// @vitest-environment node
import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  createSessionToken,
  SESSION_COOKIE_NAME,
} from "@/lib/auth/session";
import type { ImportedTrailMetadata } from "@/lib/importer/scraper";

const { importTrailFromUrlMock } = vi.hoisted(() => ({
  importTrailFromUrlMock: vi.fn(),
}));

vi.mock("@/lib/importer/scraper", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/importer/scraper")>();
  return {
    ...actual,
    importTrailFromUrl: importTrailFromUrlMock,
  };
});

import * as importUrlRoute from "@/app/api/import-url/route";
import {
  SsrfBlockedError,
  UrlImportError,
} from "@/lib/importer/scraper";

const ORIGINAL_ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
const ORIGINAL_SESSION_SECRET = process.env.SESSION_SECRET;
const ORIGINAL_JINA_API_KEY = process.env.JINA_API_KEY;

function createSampleMetadata(
  overrides: Partial<ImportedTrailMetadata> = {},
): ImportedTrailMetadata {
  return {
    sourceUrl: "https://slaskie.travel/route/1019753",
    sourceName: "slaskie.travel",
    title: "Pętla wokół Pogorii IV",
    shortDescription: "Malownicza trasa rowerowa wokół zbiornika Pogoria IV.",
    content: "Pełny opis trasy rowerowej z dobrym asfaltem i widokami.",
    coverImageUrl: "https://slaskie.travel/images/pogoria.jpg",
    imageUrls: ["https://slaskie.travel/images/pogoria.jpg"],
    gpxUrl: "https://slaskie.travel/download/route/gpx/1019753",
    gpxUrls: ["https://slaskie.travel/download/route/gpx/1019753"],
    region: "slaskie",
    distanceKm: 24.5,
    elevationGainM: 120,
    difficulty: "easy",
    surface: "asphalt",
    parsedGpx: null,
    importMethod: "direct",
    ...overrides,
  };
}

async function createAuthHeaders(): Promise<Record<string, string>> {
  const token = await createSessionToken();
  return {
    "content-type": "application/json",
    cookie: `${SESSION_COOKIE_NAME}=${token}`,
  };
}

describe("POST /api/import-url", () => {
  beforeEach(() => {
    process.env.ADMIN_PASSWORD = "super-tajne-haslo-rowerowe";
    process.env.SESSION_SECRET = "test-jwt-secret-key-at-least-32-chars";
    delete process.env.JINA_API_KEY;
    importTrailFromUrlMock.mockReset();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (ORIGINAL_ADMIN_PASSWORD === undefined) {
      delete process.env.ADMIN_PASSWORD;
    } else {
      process.env.ADMIN_PASSWORD = ORIGINAL_ADMIN_PASSWORD;
    }
    if (ORIGINAL_SESSION_SECRET === undefined) {
      delete process.env.SESSION_SECRET;
    } else {
      process.env.SESSION_SECRET = ORIGINAL_SESSION_SECRET;
    }
    if (ORIGINAL_JINA_API_KEY === undefined) {
      delete process.env.JINA_API_KEY;
    } else {
      process.env.JINA_API_KEY = ORIGINAL_JINA_API_KEY;
    }
  });

  it("AC-8: exports maxDuration = 45 for Vercel Fluid Compute headroom", () => {
    expect(
      (importUrlRoute as { maxDuration?: number }).maxDuration,
    ).toBe(45);
  });

  it("AC-9: returns 401 for unauthenticated requests before parsing or scraping", async () => {
    const req = new NextRequest("http://localhost:3000/api/import-url", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ url: "https://slaskie.travel/route/1019753" }),
    });

    const res = await importUrlRoute.POST(req);
    expect(res.status).toBe(401);
    expect(importTrailFromUrlMock).not.toHaveBeenCalled();
  });

  it("AC-9: returns 400 for invalid JSON, missing/empty url, or invalid mode", async () => {
    const headers = await createAuthHeaders();

    const invalidJsonReq = new NextRequest(
      "http://localhost:3000/api/import-url",
      {
        method: "POST",
        headers,
        body: "{not-valid-json",
      },
    );
    expect((await importUrlRoute.POST(invalidJsonReq)).status).toBe(400);

    const missingUrlReq = new NextRequest(
      "http://localhost:3000/api/import-url",
      {
        method: "POST",
        headers,
        body: JSON.stringify({}),
      },
    );
    expect((await importUrlRoute.POST(missingUrlReq)).status).toBe(400);

    const emptyUrlReq = new NextRequest(
      "http://localhost:3000/api/import-url",
      {
        method: "POST",
        headers,
        body: JSON.stringify({ url: "   " }),
      },
    );
    expect((await importUrlRoute.POST(emptyUrlReq)).status).toBe(400);

    const invalidModeReq = new NextRequest(
      "http://localhost:3000/api/import-url",
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          url: "https://slaskie.travel/route/1019753",
          mode: "playwright",
        }),
      },
    );
    const invalidModeRes = await importUrlRoute.POST(invalidModeReq);
    expect(invalidModeRes.status).toBe(400);
    const invalidModeBody = (await invalidModeRes.json()) as { error: string };
    expect(invalidModeBody.error).toContain("tryb");

    expect(importTrailFromUrlMock).not.toHaveBeenCalled();
  });

  it("AC-1 & AC-9: defaults omitted mode to 'auto' and returns 200 metadata with structured logging", async () => {
    const headers = await createAuthHeaders();
    const expectedMetadata = createSampleMetadata({ importMethod: "direct" });
    importTrailFromUrlMock.mockResolvedValueOnce(expectedMetadata);
    const infoSpy = vi.spyOn(console, "info").mockImplementation(() => {});

    const req = new NextRequest("http://localhost:3000/api/import-url", {
      method: "POST",
      headers,
      body: JSON.stringify({
        url: "  https://slaskie.travel/route/1019753?secret=token123  ",
      }),
    });

    const res = await importUrlRoute.POST(req);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(expectedMetadata);
    expect(importTrailFromUrlMock).toHaveBeenCalledWith(
      "https://slaskie.travel/route/1019753?secret=token123",
      { mode: "auto" },
    );

    expect(infoSpy).toHaveBeenCalledTimes(1);
    const loggedPayload = JSON.parse(String(infoSpy.mock.calls[0]?.[0])) as {
      event: string;
      requestId: string;
      mode: string;
      importMethod: string | null;
      targetOrigin: string | null;
      statusCode: number;
      durationMs: number;
    };
    expect(loggedPayload).toMatchObject({
      event: "import_url_completed",
      mode: "auto",
      importMethod: "direct",
      targetOrigin: "https://slaskie.travel",
      statusCode: 200,
    });
    expect(loggedPayload.requestId).toBeTruthy();
    expect(loggedPayload.durationMs).toBeGreaterThanOrEqual(0);
    expect(String(infoSpy.mock.calls[0]?.[0])).not.toContain("secret=token123");
  });

  it("AC-4: forwards explicit mode 'direct' and 'jina' to importTrailFromUrl", async () => {
    const headers = await createAuthHeaders();

    const directMetadata = createSampleMetadata({ importMethod: "direct" });
    importTrailFromUrlMock.mockResolvedValueOnce(directMetadata);
    const directReq = new NextRequest("http://localhost:3000/api/import-url", {
      method: "POST",
      headers,
      body: JSON.stringify({
        url: "https://slaskie.travel/route/1019753",
        mode: "direct",
      }),
    });
    const directRes = await importUrlRoute.POST(directReq);
    expect(directRes.status).toBe(200);
    expect(importTrailFromUrlMock).toHaveBeenNthCalledWith(
      1,
      "https://slaskie.travel/route/1019753",
      { mode: "direct" },
    );

    const jinaMetadata = createSampleMetadata({ importMethod: "jina-direct" });
    importTrailFromUrlMock.mockResolvedValueOnce(jinaMetadata);
    const jinaReq = new NextRequest("http://localhost:3000/api/import-url", {
      method: "POST",
      headers,
      body: JSON.stringify({
        url: "https://spa-trails.example/route/42",
        mode: "jina",
      }),
    });
    const jinaRes = await importUrlRoute.POST(jinaReq);
    expect(jinaRes.status).toBe(200);
    expect(await jinaRes.json()).toEqual(jinaMetadata);
    expect(importTrailFromUrlMock).toHaveBeenNthCalledWith(
      2,
      "https://spa-trails.example/route/42",
      { mode: "jina" },
    );
  });

  it("AC-5: maps SsrfBlockedError to HTTP 400", async () => {
    const headers = await createAuthHeaders();
    importTrailFromUrlMock.mockRejectedValueOnce(
      new SsrfBlockedError("Zablokowany adres prywatny (ochrona SSRF)."),
    );

    const req = new NextRequest("http://localhost:3000/api/import-url", {
      method: "POST",
      headers,
      body: JSON.stringify({
        url: "http://127.0.0.1/admin",
        mode: "jina",
      }),
    });

    const res = await importUrlRoute.POST(req);
    expect(res.status).toBe(400);
    expect(await res.json()).toEqual({
      error: "Zablokowany adres prywatny (ochrona SSRF).",
    });
  });

  it("AC-5 & AC-8: maps UrlImportError to its statusCode (422 and 502)", async () => {
    const headers = await createAuthHeaders();

    importTrailFromUrlMock.mockRejectedValueOnce(
      new UrlImportError(
        "Podany adres nie zwraca strony HTML (otrzymano: application/pdf).",
        422,
      ),
    );
    const res422 = await importUrlRoute.POST(
      new NextRequest("http://localhost:3000/api/import-url", {
        method: "POST",
        headers,
        body: JSON.stringify({ url: "https://example.org/mapa.pdf" }),
      }),
    );
    expect(res422.status).toBe(422);
    expect(await res422.json()).toEqual({
      error: "Podany adres nie zwraca strony HTML (otrzymano: application/pdf).",
    });

    importTrailFromUrlMock.mockRejectedValueOnce(
      new UrlImportError("Przekroczono czas oczekiwania na Jina Reader (18s).", 502),
    );
    const res502 = await importUrlRoute.POST(
      new NextRequest("http://localhost:3000/api/import-url", {
        method: "POST",
        headers,
        body: JSON.stringify({
          url: "https://example.org/slow-spa",
          mode: "jina",
        }),
      }),
    );
    expect(res502.status).toBe(502);
    expect(await res502.json()).toEqual({
      error: "Przekroczono czas oczekiwania na Jina Reader (18s).",
    });
  });

  it("AC-7: never leaks JINA_API_KEY in responses or structured logs on error", async () => {
    const secretKey = "jina_super_secret_key_987654321";
    process.env.JINA_API_KEY = secretKey;
    const headers = await createAuthHeaders();

    const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});

    // 1. Unexpected runtime error containing the secret
    importTrailFromUrlMock.mockRejectedValueOnce(
      new Error(`Upstream failure with Bearer ${secretKey}`),
    );
    const unexpectedRes = await importUrlRoute.POST(
      new NextRequest("http://localhost:3000/api/import-url", {
        method: "POST",
        headers,
        body: JSON.stringify({
          url: "https://example.org/trasa",
          mode: "jina",
        }),
      }),
    );
    expect(unexpectedRes.status).toBe(502);
    const unexpectedBodyText = await unexpectedRes.text();
    expect(unexpectedBodyText).not.toContain(secretKey);

    // 2. UrlImportError whose message accidentally includes the secret
    importTrailFromUrlMock.mockRejectedValueOnce(
      new UrlImportError(`Jina error with key ${secretKey}`, 502),
    );
    const importErrRes = await importUrlRoute.POST(
      new NextRequest("http://localhost:3000/api/import-url", {
        method: "POST",
        headers,
        body: JSON.stringify({
          url: "https://example.org/trasa",
          mode: "jina",
        }),
      }),
    );
    expect(importErrRes.status).toBe(502);
    const importErrBodyText = await importErrRes.text();
    expect(importErrBodyText).not.toContain(secretKey);

    // Verify no console output ever contains the secret
    const allLogs = [
      ...warnSpy.mock.calls.map((c) => c.join(" ")),
      ...errorSpy.mock.calls.map((c) => c.join(" ")),
    ].join("\n");
    expect(allLogs).not.toContain(secretKey);
  });
});
