import { randomUUID } from "node:crypto";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";
import { isAuthenticatedRequest } from "@/lib/auth/session";
import {
  type ImportMethod,
  type ImportMode,
  importTrailFromUrl,
  SsrfBlockedError,
  UrlImportError,
} from "@/lib/importer/scraper";

export const maxDuration = 45;

const importUrlBodySchema = z.object({
  url: z
    .string({ message: "Adres URL musi być tekstem." })
    .trim()
    .min(1, "Podaj adres URL strony ze szlakiem."),
  mode: z
    .enum(["auto", "direct", "jina"], {
      message: "Nieprawidłowy tryb importu (dozwolone: auto, direct, jina).",
    })
    .optional()
    .default("auto"),
});

function extractTargetOrigin(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    return parsed.origin && parsed.origin !== "null" ? parsed.origin : null;
  } catch {
    return null;
  }
}

function redactSecrets(message: string): string {
  const jinaApiKey = process.env.JINA_API_KEY?.trim();
  if (!jinaApiKey) {
    return message;
  }
  return message.replaceAll(jinaApiKey, "[REDACTED]");
}

function logImportOutcome(entry: {
  event: "import_url_completed" | "import_url_failed";
  requestId: string;
  mode: ImportMode;
  importMethod: ImportMethod | null;
  targetOrigin: string | null;
  statusCode: number;
  durationMs: number;
}): void {
  const serialized = JSON.stringify(entry);
  if (entry.event === "import_url_completed") {
    console.info(serialized);
  } else {
    console.warn(serialized);
  }
}

export async function POST(request: NextRequest) {
  const authenticated = await isAuthenticatedRequest(request);
  if (!authenticated) {
    return NextResponse.json(
      { error: "Brak autoryzacji. Zaloguj się, aby importować szlaki z linku." },
      { status: 401 },
    );
  }

  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return NextResponse.json(
      { error: "Niepoprawny format JSON w treści żądania." },
      { status: 400 },
    );
  }

  const parsed = importUrlBodySchema.safeParse(rawBody);
  if (!parsed.success) {
    return NextResponse.json(
      {
        error:
          parsed.error.issues[0]?.message ?? "Podaj poprawny adres URL.",
      },
      { status: 400 },
    );
  }

  const requestId = randomUUID();
  const startedAt = Date.now();
  const targetOrigin = extractTargetOrigin(parsed.data.url);

  try {
    const metadata = await importTrailFromUrl(parsed.data.url, {
      mode: parsed.data.mode,
    });
    logImportOutcome({
      event: "import_url_completed",
      requestId,
      mode: parsed.data.mode,
      importMethod: metadata.importMethod ?? null,
      targetOrigin,
      statusCode: 200,
      durationMs: Math.max(0, Date.now() - startedAt),
    });
    return NextResponse.json(metadata, { status: 200 });
  } catch (error) {
    let statusCode: 400 | 422 | 502 = 502;
    let errorMessage =
      "Nie udało się zaimportować metadanych z podanego adresu URL.";

    if (error instanceof SsrfBlockedError) {
      statusCode = 400;
      errorMessage = redactSecrets(error.message);
    } else if (error instanceof UrlImportError) {
      statusCode = error.statusCode;
      errorMessage = redactSecrets(error.message);
    }

    logImportOutcome({
      event: "import_url_failed",
      requestId,
      mode: parsed.data.mode,
      importMethod: null,
      targetOrigin,
      statusCode,
      durationMs: Math.max(0, Date.now() - startedAt),
    });
    return NextResponse.json({ error: errorMessage }, { status: statusCode });
  }
}
