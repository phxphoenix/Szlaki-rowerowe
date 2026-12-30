import dns from "node:dns/promises";
import net from "node:net";
import type { Difficulty, RegionSlug, Surface } from "@/lib/constants/regions";
import { parseGpx, type ParsedGpxResult } from "@/lib/gpx/parser";

export const DEFAULT_TIMEOUT_MS = 8_000;
export const DEFAULT_JINA_TIMEOUT_MS = 18_000;
const DEFAULT_JINA_BASE_URL = "https://r.jina.ai/";
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024; // 2 MB
const MAX_GPX_RESPONSE_BYTES = 5 * 1024 * 1024; // 5 MB
const MAX_REDIRECTS = 3;
const MAX_SHORT_DESCRIPTION_LENGTH = 360;
const MAX_CONTENT_LENGTH = 4_000;
const THIN_CONTENT_THRESHOLD = 120;

export type ImportMode = "auto" | "direct" | "jina";

export type ImportMethod =
  | "direct"
  | "jina-fallback"
  | "jina-enriched"
  | "jina-direct";

export class SsrfBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SsrfBlockedError";
  }
}

export class UrlImportError extends Error {
  readonly statusCode: 400 | 422 | 502;

  constructor(message: string, statusCode: 400 | 422 | 502 = 502) {
    super(message);
    this.name = "UrlImportError";
    this.statusCode = statusCode;
  }
}

class InternalUpstreamImportError extends UrlImportError {
  readonly upstreamStatus?: number;
  readonly fallbackEligible: boolean;

  constructor(
    message: string,
    statusCode: 400 | 422 | 502,
    options: { upstreamStatus?: number; fallbackEligible: boolean },
  ) {
    super(message, statusCode);
    this.name = "UrlImportError";
    this.upstreamStatus = options.upstreamStatus;
    this.fallbackEligible = options.fallbackEligible;
  }
}

export interface DnsAddressRecord {
  address: string;
  family?: number;
}

export type DnsResolver = (hostname: string) => Promise<DnsAddressRecord[]>;

export interface ImportUrlOptions {
  resolveDns?: DnsResolver;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
  mode?: ImportMode;
  jinaTimeoutMs?: number;
  jinaApiKey?: string;
  /** Internal/test seam only — NEVER derived from user input. */
  jinaBaseUrl?: string;
}

export interface ImportedTrailMetadata {
  sourceUrl: string;
  sourceName: string | null;
  title: string | null;
  shortDescription: string | null;
  content: string | null;
  coverImageUrl: string | null;
  imageUrls: string[];
  gpxUrl: string | null;
  gpxUrls: string[];
  region: RegionSlug | null;
  distanceKm: number | null;
  elevationGainM: number | null;
  difficulty: Difficulty | null;
  surface: Surface | null;
  parsedGpx?: ParsedGpxResult | null;
  importMethod?: ImportMethod;
}

function stripIpv6BracketsAndZone(ip: string): string {
  const withoutBrackets =
    ip.startsWith("[") && ip.endsWith("]") ? ip.slice(1, -1) : ip;
  const zoneIndex = withoutBrackets.indexOf("%");
  return zoneIndex === -1
    ? withoutBrackets
    : withoutBrackets.slice(0, zoneIndex);
}

function parseIpv4Octets(ip: string): [number, number, number, number] | null {
  const parts = ip.split(".");
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d+$/.test(part)) return null;
    const value = Number(part);
    if (!Number.isInteger(value) || value < 0 || value > 255) return null;
    octets.push(value);
  }
  return [octets[0], octets[1], octets[2], octets[3]];
}

function isBlockedIpv4Octets(
  octets: readonly [number, number, number, number],
): boolean {
  const [a, b, c] = octets;
  if (a === 0) return true; // 0.0.0.0/8
  if (a === 10) return true; // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT)
  if (a === 127) return true; // 127.0.0.0/8 (loopback)
  if (a === 169 && b === 254) return true; // 169.254.0.0/16 (link-local / metadata)
  if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
  if (a === 192 && b === 0 && c === 0) return true; // 192.0.0.0/24
  if (a === 192 && b === 168) return true; // 192.168.0.0/16
  if (a >= 224) return true; // multicast & reserved (224.0.0.0/4+)
  return false;
}

function expandIpv6Groups(ip: string): number[] | null {
  let working = ip.toLowerCase();
  const lastColon = working.lastIndexOf(":");
  if (lastColon !== -1 && working.slice(lastColon + 1).includes(".")) {
    const ipv4Part = working.slice(lastColon + 1);
    const octets = parseIpv4Octets(ipv4Part);
    if (!octets) return null;
    const high = ((octets[0] << 8) | octets[1]).toString(16);
    const low = ((octets[2] << 8) | octets[3]).toString(16);
    working = `${working.slice(0, lastColon)}:${high}:${low}`;
  }

  const doubleColonParts = working.split("::");
  if (doubleColonParts.length > 2) return null;

  const left =
    doubleColonParts[0] !== "" ? doubleColonParts[0].split(":") : [];
  const right =
    doubleColonParts.length === 2 && doubleColonParts[1] !== ""
      ? doubleColonParts[1].split(":")
      : [];

  if (doubleColonParts.length === 1 && left.length !== 8) return null;
  if (doubleColonParts.length === 2 && left.length + right.length >= 8) {
    return null;
  }

  const missing =
    doubleColonParts.length === 2 ? 8 - (left.length + right.length) : 0;
  const rawGroups = [...left, ...Array<string>(missing).fill("0"), ...right];

  if (rawGroups.length !== 8) return null;

  const groups: number[] = [];
  for (const hex of rawGroups) {
    if (!/^[0-9a-f]{1,4}$/.test(hex)) return null;
    groups.push(Number.parseInt(hex, 16));
  }
  return groups;
}

function isBlockedIpv6(ip: string): boolean {
  const groups = expandIpv6Groups(ip);
  if (!groups) return true;

  const isAllZero = groups.every((group) => group === 0);
  if (isAllZero) return true; // ::

  const isLoopback =
    groups.slice(0, 7).every((group) => group === 0) && groups[7] === 1;
  if (isLoopback) return true; // ::1

  const isIpv4Mapped =
    groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff;
  const isIpv4Compatible =
    groups.slice(0, 6).every((group) => group === 0) &&
    (groups[6] !== 0 || groups[7] > 1);

  if (isIpv4Mapped || isIpv4Compatible) {
    const octets: [number, number, number, number] = [
      (groups[6] >> 8) & 0xff,
      groups[6] & 0xff,
      (groups[7] >> 8) & 0xff,
      groups[7] & 0xff,
    ];
    return isBlockedIpv4Octets(octets);
  }

  const first = groups[0];
  if ((first & 0xfe00) === 0xfc00) return true; // fc00::/7 (unique local)
  if ((first & 0xffc0) === 0xfe80) return true; // fe80::/10 (link-local)
  if ((first & 0xffc0) === 0xfec0) return true; // fec0::/10 (site-local)
  if ((first & 0xff00) === 0xff00) return true; // ff00::/8 (multicast)

  return false;
}

export function isBlockedIpAddress(rawIp: string): boolean {
  const cleanIp = stripIpv6BracketsAndZone(rawIp.trim());
  const version = net.isIP(cleanIp);
  if (version === 4) {
    const octets = parseIpv4Octets(cleanIp);
    return octets ? isBlockedIpv4Octets(octets) : true;
  }
  if (version === 6) {
    return isBlockedIpv6(cleanIp);
  }
  return false;
}

function isBlockedHostname(hostname: string): boolean {
  const clean = stripIpv6BracketsAndZone(hostname.toLowerCase()).replace(
    /\.+$/,
    "",
  );
  if (!clean) return true;

  if (
    clean === "localhost" ||
    clean.endsWith(".localhost") ||
    clean.endsWith(".local") ||
    clean.endsWith(".internal") ||
    clean.endsWith(".arpa") ||
    clean === "ip6-localhost" ||
    clean === "ip6-loopback" ||
    clean === "metadata.google.internal"
  ) {
    return true;
  }

  if (net.isIP(clean) !== 0) {
    return isBlockedIpAddress(clean);
  }

  return false;
}

/**
 * Waliduje zewnętrzny URL przed pobraniem (ochrona przed SSRF).
 * Akceptuje wyłącznie `http:` i `https:`, blokuje localhost, domeny lokalne oraz prywatne IPv4/IPv6.
 */
export function validateSafeExternalUrl(rawUrl: string): URL {
  if (typeof rawUrl !== "string" || rawUrl.trim().length === 0) {
    throw new UrlImportError("Podaj adres URL do zaimportowania.", 400);
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new UrlImportError("Nieprawidłowy format adresu URL.", 400);
  }

  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new SsrfBlockedError(
      `Niedozwolony protokół (${parsed.protocol}). Akceptowane są wyłącznie http:// i https://.`,
    );
  }

  if (parsed.username || parsed.password) {
    throw new SsrfBlockedError(
      "Adres URL nie może zawierać wbudowanych danych uwierzytelniających.",
    );
  }

  if (isBlockedHostname(parsed.hostname)) {
    throw new SsrfBlockedError(
      "Dostęp do adresów lokalnych, localhost oraz sieci prywatnych jest zablokowany (ochrona SSRF).",
    );
  }

  return parsed;
}

const defaultDnsResolver: DnsResolver = async (hostname: string) => {
  const results = await dns.lookup(hostname, { all: true });
  return results.map((entry) => ({
    address: entry.address,
    family: entry.family,
  }));
};

export async function assertSafeResolvedHost(
  url: URL,
  resolveDns: DnsResolver = defaultDnsResolver,
): Promise<void> {
  const cleanHost = stripIpv6BracketsAndZone(url.hostname.toLowerCase());
  if (net.isIP(cleanHost) !== 0) {
    if (isBlockedIpAddress(cleanHost)) {
      throw new SsrfBlockedError(
        "Docelowy adres IP należy do sieci prywatnej lub lokalnej.",
      );
    }
    return;
  }

  let records: DnsAddressRecord[];
  try {
    records = await resolveDns(cleanHost);
  } catch {
    throw new UrlImportError(
      "Nie udało się rozwiązać nazwy domeny (błąd DNS).",
      502,
    );
  }

  if (!records || records.length === 0) {
    throw new UrlImportError(
      "Nie znaleziono publicznego adresu IP dla podanej domeny.",
      502,
    );
  }

  for (const record of records) {
    if (isBlockedIpAddress(record.address)) {
      throw new SsrfBlockedError(
        "Domena wskazuje na prywatny lub lokalny adres IP (ochrona SSRF).",
      );
    }
  }
}

const NAMED_HTML_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  ndash: "–",
  mdash: "—",
  hellip: "…",
  oacute: "ó",
  Oacute: "Ó",
};

function decodeHtmlEntities(input: string): string {
  return input
    .replace(/&#x([0-9a-f]+);/gi, (_, hex: string) => {
      const code = Number.parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : "";
    })
    .replace(/&#(\d+);/g, (_, dec: string) => {
      const code = Number.parseInt(dec, 10);
      return Number.isFinite(code) && code > 0 ? String.fromCodePoint(code) : "";
    })
    .replace(/&([a-zA-Z]+);/g, (full, name: string) => {
      return NAMED_HTML_ENTITIES[name] ?? full;
    })
    .replace(/\s+/g, " ")
    .trim();
}

function parseAttributes(tagContent: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRegex =
    /([a-zA-Z0-9_:-]+)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;

  for (const match of tagContent.matchAll(attrRegex)) {
    const key = match[1].toLowerCase();
    const rawValue = match[2] ?? match[3] ?? match[4] ?? "";
    attrs[key] = decodeHtmlEntities(rawValue);
  }

  return attrs;
}

function stripTags(html: string): string {
  return decodeHtmlEntities(
    html
      .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
      .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ")
      .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, " ")
      .replace(/<[^>]+>/g, " "),
  );
}

function resolveHttpUrl(candidate: string, baseUrl: string): string | null {
  const trimmed = candidate.trim();
  if (!trimmed || trimmed.startsWith("data:") || trimmed.startsWith("javascript:")) {
    return null;
  }
  try {
    const resolved = new URL(trimmed, baseUrl);
    if (resolved.protocol !== "http:" && resolved.protocol !== "https:") {
      return null;
    }
    return resolved.toString();
  } catch {
    return null;
  }
}

interface JsonLdExtracted {
  title?: string;
  description?: string;
  images: string[];
}

function collectJsonLdNodes(input: unknown, out: Record<string, unknown>[]): void {
  if (!input) return;
  if (Array.isArray(input)) {
    for (const item of input) {
      collectJsonLdNodes(item, out);
    }
    return;
  }
  if (typeof input === "object") {
    const record = input as Record<string, unknown>;
    out.push(record);
    if (Array.isArray(record["@graph"])) {
      collectJsonLdNodes(record["@graph"], out);
    }
  }
}

function extractImageFromJsonLdValue(value: unknown, baseUrl: string): string[] {
  if (typeof value === "string") {
    const resolved = resolveHttpUrl(value, baseUrl);
    return resolved ? [resolved] : [];
  }
  if (Array.isArray(value)) {
    return value.flatMap((item) => extractImageFromJsonLdValue(item, baseUrl));
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const candidate = record.url ?? record.contentUrl;
    if (typeof candidate === "string") {
      const resolved = resolveHttpUrl(candidate, baseUrl);
      return resolved ? [resolved] : [];
    }
  }
  return [];
}

function extractJsonLd(html: string, baseUrl: string): JsonLdExtracted {
  const images: string[] = [];
  let title: string | undefined;
  let description: string | undefined;

  const scriptRegex =
    /<script\b[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;

  for (const match of html.matchAll(scriptRegex)) {
    const rawJson = match[1]?.trim();
    if (!rawJson) continue;

    try {
      const parsed = JSON.parse(rawJson) as unknown;
      const nodes: Record<string, unknown>[] = [];
      collectJsonLdNodes(parsed, nodes);

      for (const node of nodes) {
        if (!title) {
          const rawTitle = node.name ?? node.headline;
          if (typeof rawTitle === "string" && rawTitle.trim().length > 0) {
            title = decodeHtmlEntities(rawTitle);
          }
        }
        if (!description && typeof node.description === "string") {
          const cleaned = decodeHtmlEntities(node.description);
          if (cleaned.length > 0) {
            description = cleaned;
          }
        }
        if (node.image !== undefined) {
          images.push(...extractImageFromJsonLdValue(node.image, baseUrl));
        }
      }
    } catch {
      // Ignoruj uszkodzony JSON-LD na zewnętrznej stronie
    }
  }

  return { title, description, images };
}

function truncateText(text: string, maxLength: number): string {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (normalized.length <= maxLength) {
    return normalized;
  }
  const sliced = normalized.slice(0, maxLength - 1);
  const lastSpace = sliced.lastIndexOf(" ");
  if (lastSpace > maxLength * 0.6) {
    return `${sliced.slice(0, lastSpace)}…`;
  }
  return `${sliced}…`;
}

function cleanSiteSuffix(title: string, hostname: string): string {
  if (hostname === "slaskie.travel" || hostname.endsWith(".slaskie.travel")) {
    return title
      .replace(/\s*[|\-–—]\s*(?:SLASKIE\.travel|Śląskie[^|\-–—]*)$/i, "")
      .trim();
  }
  return title.trim();
}

function parsePolishNumber(raw: string): number | null {
  const normalized = raw.replace(/\s+/g, "").replace(",", ".");
  const parsed = Number(normalized);
  return Number.isFinite(parsed) ? parsed : null;
}

function inferTelemetryFromText(text: string): {
  distanceKm: number | null;
  elevationGainM: number | null;
  difficulty: Difficulty | null;
  surface: Surface | null;
} {
  let distanceKm: number | null = null;
  const labeledDistanceMatch =
    /(?:długość|dlugosc|dystans|trasa(?:\s+ma)?)\s*:?\s*(\d{1,4}(?:[.,]\d{1,2})?)\s*km\b/i.exec(
      text,
    ) ?? /\b(\d{1,4}(?:[.,]\d{1,2})?)\s*km\b/i.exec(text);

  if (labeledDistanceMatch?.[1]) {
    const candidate = parsePolishNumber(labeledDistanceMatch[1]);
    if (candidate !== null && candidate > 0 && candidate <= 2500) {
      distanceKm = Math.round(candidate * 100) / 100;
    }
  }

  let elevationGainM: number | null = null;
  const elevationMatch =
    /(?:przewyższeni[ae]|suma\s+podejść|podjazdy)\s*:?\s*(\d{1,5})\s*m\b/i.exec(
      text,
    );
  if (elevationMatch?.[1]) {
    const candidate = Number.parseInt(elevationMatch[1], 10);
    if (Number.isFinite(candidate) && candidate >= 0 && candidate <= 50000) {
      elevationGainM = candidate;
    }
  }

  let difficulty: Difficulty | null = null;
  if (/(?:poziom\s+trudności|trudność)\s*:?\s*(?:łatw|rodzin)/i.test(text)) {
    difficulty = "easy";
  } else if (
    /(?:poziom\s+trudności|trudność)\s*:?\s*(?:średni|umiarkowan)/i.test(text)
  ) {
    difficulty = "moderate";
  } else if (
    /(?:poziom\s+trudności|trudność)\s*:?\s*(?:trudn|wymagając|górsk)/i.test(
      text,
    )
  ) {
    difficulty = "hard";
  }

  let surface: Surface | null = null;
  if (/nawierzchni[ae]\s*:?\s*asfalt/i.test(text)) {
    surface = "asphalt";
  } else if (/nawierzchni[ae]\s*:?\s*(?:szuter|szutrow|leśn)/i.test(text)) {
    surface = "gravel";
  } else if (/nawierzchni[ae]\s*:?\s*mieszan/i.test(text)) {
    surface = "mixed";
  } else if (/nawierzchni[ae]\s*:?\s*(?:teren|mtb|gruntow)/i.test(text)) {
    surface = "offroad";
  }

  return { distanceKm, elevationGainM, difficulty, surface };
}

/**
 * Czysta funkcja wyciągająca metadane szlaku rowerowego z kodu HTML strony zewnętrznej.
 */
export function extractTrailMetadataFromHtml(
  html: string,
  sourceUrl: string,
): ImportedTrailMetadata {
  let hostname = "";
  try {
    hostname = new URL(sourceUrl).hostname.toLowerCase();
  } catch {
    hostname = "";
  }

  const isSlaskieTravel =
    hostname === "slaskie.travel" || hostname.endsWith(".slaskie.travel");

  const metaByProperty = new Map<string, string>();
  const metaByName = new Map<string, string>();

  for (const match of html.matchAll(/<meta\b([^>]+)>/gi)) {
    const attrs = parseAttributes(match[1]);
    const content = attrs.content?.trim();
    if (!content) continue;

    if (attrs.property) {
      const key = attrs.property.toLowerCase();
      if (!metaByProperty.has(key)) {
        metaByProperty.set(key, content);
      }
    }
    if (attrs.name) {
      const key = attrs.name.toLowerCase();
      if (!metaByName.has(key)) {
        metaByName.set(key, content);
      }
    }
  }

  const jsonLd = extractJsonLd(html, sourceUrl);

  const titleMatch = /<title\b[^>]*>([\s\S]*?)<\/title>/i.exec(html);
  const rawTitleTag = titleMatch?.[1] ? stripTags(titleMatch[1]) : undefined;

  const h1Match = /<h1\b[^>]*>([\s\S]*?)<\/h1>/i.exec(html);
  const rawH1 = h1Match?.[1] ? stripTags(h1Match[1]) : undefined;

  const rawTitle =
    metaByProperty.get("og:title") ??
    metaByName.get("twitter:title") ??
    jsonLd.title ??
    rawH1 ??
    rawTitleTag ??
    null;

  const title = rawTitle ? cleanSiteSuffix(rawTitle, hostname) || null : null;

  const paragraphs: string[] = [];
  for (const match of html.matchAll(/<p\b[^>]*>([\s\S]*?)<\/p>/gi)) {
    const text = stripTags(match[1]);
    if (text.length >= 25) {
      paragraphs.push(text);
    }
    if (paragraphs.length >= 5) break;
  }

  const rawDescription =
    metaByProperty.get("og:description") ??
    metaByName.get("description") ??
    metaByName.get("twitter:description") ??
    jsonLd.description ??
    paragraphs[0] ??
    null;

  const shortDescription = rawDescription
    ? truncateText(rawDescription, MAX_SHORT_DESCRIPTION_LENGTH)
    : null;

  const contentParts: string[] = [];
  if (rawDescription) {
    contentParts.push(rawDescription);
  }
  for (const paragraph of paragraphs) {
    if (!contentParts.some((existing) => existing.includes(paragraph))) {
      contentParts.push(paragraph);
    }
  }
  const content =
    contentParts.length > 0 ? contentParts.join("\n\n").slice(0, 4000) : null;

  // Zbieranie linków .gpx
  const gpxSet = new Set<string>();
  const attrUrlRegex =
    /(?:href|data-gpx|data-url|content)\s*=\s*(?:"([^"]*\.gpx(?:\?[^"]*)?)"|'([^']*\.gpx(?:\?[^']*)?)')/gi;
  for (const match of html.matchAll(attrUrlRegex)) {
    const candidate = match[1] ?? match[2] ?? "";
    const resolved = resolveHttpUrl(candidate, sourceUrl);
    if (resolved) {
      gpxSet.add(resolved);
    }
  }
  const inlineGpxRegex = /https?:\/\/[^\s"'<>()]+?\.gpx(?:\?[^\s"'<>()]*)?/gi;
  for (const match of html.matchAll(inlineGpxRegex)) {
    const resolved = resolveHttpUrl(match[0], sourceUrl);
    if (resolved) {
      gpxSet.add(resolved);
    }
  }
  if (isSlaskieTravel) {
    const slaskieGpxMatch =
      /\/download\/route\/gpx\/(\d+)/i.exec(html) ??
      (gpxSet.size === 0 ? /\/route\/(\d+)/i.exec(sourceUrl) : null);
    if (slaskieGpxMatch?.[1]) {
      const resolved = resolveHttpUrl(
        `/download/route/gpx/${slaskieGpxMatch[1]}`,
        sourceUrl,
      );
      if (resolved) {
        gpxSet.add(resolved);
      }
    }
  }
  const gpxUrls = Array.from(gpxSet);

  // Zbieranie obrazów
  const imageSet = new Set<string>();
  const addImageCandidate = (rawCandidate: string | undefined) => {
    if (!rawCandidate) return;
    const resolved = resolveHttpUrl(rawCandidate, sourceUrl);
    if (resolved) {
      imageSet.add(resolved);
    }
  };

  addImageCandidate(metaByProperty.get("og:image"));
  addImageCandidate(metaByProperty.get("og:image:secure_url"));
  addImageCandidate(metaByName.get("twitter:image"));
  for (const img of jsonLd.images) {
    addImageCandidate(img);
  }
  for (const match of html.matchAll(/<img\b([^>]+)>/gi)) {
    const attrs = parseAttributes(match[1]);
    const src = attrs.src ?? attrs["data-src"];
    if (!src) continue;
    if (/favicon|sprite|logo|pixel|spacer/i.test(src)) continue;
    addImageCandidate(src);
  }

  const imageUrls = Array.from(imageSet);
  const coverImageUrl = imageUrls[0] ?? null;

  const plainText = stripTags(html);
  const telemetry = isSlaskieTravel
    ? inferTelemetryFromText(plainText)
    : inferTelemetryFromText(
        [rawDescription ?? "", ...paragraphs].join(" "),
      );

  const sourceName = isSlaskieTravel
    ? "SLASKIE.travel"
    : metaByProperty.get("og:site_name") ??
      (hostname ? hostname.replace(/^www\./, "") : null);

  const region: RegionSlug | null = isSlaskieTravel ? "slaskie" : null;

  return {
    sourceUrl,
    sourceName,
    title,
    shortDescription,
    content,
    coverImageUrl,
    imageUrls,
    gpxUrl: gpxUrls[0] ?? null,
    gpxUrls,
    region,
    distanceKm: telemetry.distanceKm,
    elevationGainM: telemetry.elevationGainM,
    difficulty: telemetry.difficulty,
    surface: telemetry.surface,
    parsedGpx: null,
  };
}

function isSlaskieTravelHostname(hostname: string): boolean {
  return hostname === "slaskie.travel" || hostname.endsWith(".slaskie.travel");
}

function getHostname(sourceUrl: string): string {
  try {
    return new URL(sourceUrl).hostname.toLowerCase();
  } catch {
    return "";
  }
}

function stripMarkdownInlineSyntax(text: string): string {
  return text
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, "$1")
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/[*_`~]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

function stripMarkdownUrlToken(rawTarget: string): string {
  const trimmed = rawTarget.trim();
  if (trimmed.startsWith("<")) {
    const closing = trimmed.indexOf(">");
    if (closing > 1) {
      return trimmed.slice(1, closing).trim();
    }
  }
  return trimmed.split(/\s+/)[0] ?? "";
}

function isGpxCandidateUrl(url: string, isSlaskieTravel: boolean): boolean {
  if (/\.gpx(?:[?&#]|$)/i.test(url)) return true;
  if (isSlaskieTravel && /\/download\/route\/gpx\/\d+(?:[?&#]|$)/i.test(url)) {
    return true;
  }
  return false;
}

function extractStringUrlsFromSummary(
  summary: unknown,
  preferredObjectKeys: readonly string[],
): string[] {
  if (!summary || typeof summary !== "object") return [];
  const results: string[] = [];

  if (Array.isArray(summary)) {
    for (const entry of summary) {
      if (typeof entry === "string") {
        results.push(entry);
      } else if (Array.isArray(entry)) {
        const tupleUrl = entry[1] ?? entry[0];
        if (typeof tupleUrl === "string") {
          results.push(tupleUrl);
        }
      } else if (entry && typeof entry === "object") {
        const record = entry as Record<string, unknown>;
        for (const key of preferredObjectKeys) {
          const value = record[key];
          if (typeof value === "string") {
            results.push(value);
            break;
          }
        }
      }
    }
    return results;
  }

  for (const value of Object.values(summary as Record<string, unknown>)) {
    if (typeof value === "string") {
      results.push(value);
    }
  }
  return results;
}

function extractMarkdownTitle(markdown: string): string | null {
  const h1Match = /^#\s+(.+)$/m.exec(markdown);
  if (h1Match?.[1]) {
    const cleaned = stripMarkdownInlineSyntax(h1Match[1]);
    if (cleaned) return cleaned;
  }
  const h2Match = /^##\s+(.+)$/m.exec(markdown);
  if (h2Match?.[1]) {
    const cleaned = stripMarkdownInlineSyntax(h2Match[1]);
    if (cleaned) return cleaned;
  }
  return null;
}

function extractMarkdownParagraphs(markdown: string): string[] {
  const blocks = markdown.split(/\n{2,}/);
  const paragraphs: string[] = [];

  for (const rawBlock of blocks) {
    const trimmed = rawBlock.trim();
    if (!trimmed) continue;
    if (/^(?:#{1,6}\s|!\[|\||>|---|[*]{3}|```)/.test(trimmed)) continue;

    const cleaned = stripMarkdownInlineSyntax(trimmed);
    if (cleaned.length >= 25) {
      paragraphs.push(cleaned);
    }
    if (paragraphs.length >= 5) break;
  }

  return paragraphs;
}

function normalizeMarkdownContent(raw: string): string {
  return raw
    .replace(/\r\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim()
    .slice(0, MAX_CONTENT_LENGTH);
}

/**
 * Czysta funkcja sprawdzająca, czy metadane z bezpośredniego HTML są zbyt ubogie (np. shell SPA)
 * i kwalifikują się do wzbogacenia przez Jina AI Reader.
 */
export function isThinTrailMetadata(metadata: ImportedTrailMetadata): boolean {
  if (!metadata.title || metadata.title.trim().length === 0) {
    return true;
  }
  const contentLength = metadata.content?.trim().length ?? 0;
  return contentLength < THIN_CONTENT_THRESHOLD && metadata.gpxUrls.length === 0;
}

/**
 * Czysta funkcja parsująca odpowiedź JSON usługi Jina AI Reader (`Accept: application/json`)
 * na strukturę `ImportedTrailMetadata` z rygorystycznym filtrowaniem adresów URL.
 */
export function extractTrailMetadataFromJinaResponse(
  rawJson: string,
  sourceUrl: string,
): ImportedTrailMetadata {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    throw new UrlImportError(
      "Nieprawidłowa odpowiedź JSON z usługi Jina Reader.",
      502,
    );
  }

  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new UrlImportError(
      "Nieprawidłowa odpowiedź JSON z usługi Jina Reader.",
      502,
    );
  }

  const envelope = parsed as Record<string, unknown>;
  if (typeof envelope.code === "number" && envelope.code >= 400) {
    throw new UrlImportError(
      `Usługa Jina Reader zwróciła błąd HTTP ${envelope.code}.`,
      502,
    );
  }

  const data = envelope.data;
  if (!data || typeof data !== "object" || Array.isArray(data)) {
    throw new UrlImportError(
      "Nieprawidłowa odpowiedź JSON z usługi Jina Reader.",
      502,
    );
  }

  const record = data as Record<string, unknown>;
  const hostname = getHostname(sourceUrl);
  const isSlaskieTravel = isSlaskieTravelHostname(hostname);

  const meta = new Map<string, string>();
  if (
    record.metadata &&
    typeof record.metadata === "object" &&
    !Array.isArray(record.metadata)
  ) {
    for (const [key, value] of Object.entries(
      record.metadata as Record<string, unknown>,
    )) {
      if (typeof value === "string" && value.trim().length > 0) {
        const lowerKey = key.toLowerCase();
        if (!meta.has(lowerKey)) {
          meta.set(lowerKey, value.trim());
        }
      }
    }
  }

  const rawMarkdown =
    typeof record.content === "string" ? record.content.replace(/\r\n/g, "\n") : "";
  const normalizedContent = normalizeMarkdownContent(rawMarkdown);
  const paragraphs = extractMarkdownParagraphs(rawMarkdown);

  const rawTitle =
    (typeof record.title === "string" && record.title.trim()) ||
    meta.get("og:title") ||
    meta.get("twitter:title") ||
    extractMarkdownTitle(rawMarkdown) ||
    null;

  const title = rawTitle ? cleanSiteSuffix(rawTitle, hostname) || null : null;

  const rawDescription =
    (typeof record.description === "string" && record.description.trim()) ||
    meta.get("og:description") ||
    meta.get("description") ||
    meta.get("twitter:description") ||
    paragraphs[0] ||
    null;

  const shortDescription = rawDescription
    ? truncateText(rawDescription, MAX_SHORT_DESCRIPTION_LENGTH)
    : null;

  const content = normalizedContent || (rawDescription ? rawDescription.slice(0, MAX_CONTENT_LENGTH) : null);

  const gpxSet = new Set<string>();
  const addGpxCandidate = (rawCandidate: string) => {
    const resolved = resolveHttpUrl(rawCandidate, sourceUrl);
    if (resolved && isGpxCandidateUrl(resolved, isSlaskieTravel)) {
      gpxSet.add(resolved);
    }
  };

  for (const linkUrl of extractStringUrlsFromSummary(record.links, [
    "url",
    "href",
  ])) {
    addGpxCandidate(linkUrl);
  }
  for (const match of rawMarkdown.matchAll(/(?<!!)\[[^\]]*\]\(([^)]+)\)/g)) {
    const target = match[1] ? stripMarkdownUrlToken(match[1]) : "";
    if (target) {
      addGpxCandidate(target);
    }
  }
  const inlineGpxRegex = /https?:\/\/[^\s"'<>()]+?\.gpx(?:\?[^\s"'<>()]*)?/gi;
  for (const match of rawMarkdown.matchAll(inlineGpxRegex)) {
    addGpxCandidate(match[0]);
  }
  if (isSlaskieTravel) {
    const slaskieGpxMatch =
      /\/download\/route\/gpx\/(\d+)/i.exec(rawMarkdown) ??
      (gpxSet.size === 0 ? /\/route\/(\d+)/i.exec(sourceUrl) : null);
    if (slaskieGpxMatch?.[1]) {
      const resolved = resolveHttpUrl(
        `/download/route/gpx/${slaskieGpxMatch[1]}`,
        sourceUrl,
      );
      if (resolved) {
        gpxSet.add(resolved);
      }
    }
  }
  const gpxUrls = Array.from(gpxSet);

  const imageSet = new Set<string>();
  const addImageCandidate = (
    rawCandidate: string | undefined,
    filterNoise: boolean,
  ) => {
    if (!rawCandidate) return;
    if (filterNoise && /favicon|sprite|logo|pixel|spacer/i.test(rawCandidate)) {
      return;
    }
    const resolved = resolveHttpUrl(rawCandidate, sourceUrl);
    if (resolved) {
      imageSet.add(resolved);
    }
  };

  addImageCandidate(meta.get("og:image"), false);
  addImageCandidate(meta.get("og:image:secure_url"), false);
  addImageCandidate(meta.get("twitter:image"), false);

  for (const imageUrl of extractStringUrlsFromSummary(record.images, [
    "url",
    "src",
  ])) {
    addImageCandidate(imageUrl, true);
  }
  for (const match of rawMarkdown.matchAll(/!\[[^\]]*\]\(([^)]+)\)/g)) {
    const target = match[1] ? stripMarkdownUrlToken(match[1]) : "";
    addImageCandidate(target, true);
  }

  const imageUrls = Array.from(imageSet);
  const coverImageUrl = imageUrls[0] ?? null;

  const telemetryText = [
    rawDescription ?? "",
    stripMarkdownInlineSyntax(rawMarkdown),
  ].join(" ");
  const telemetry = inferTelemetryFromText(telemetryText);

  const sourceName = isSlaskieTravel
    ? "SLASKIE.travel"
    : meta.get("og:site_name") ??
      (hostname ? hostname.replace(/^www\./, "") : null);

  const region: RegionSlug | null = isSlaskieTravel ? "slaskie" : null;

  return {
    sourceUrl,
    sourceName,
    title,
    shortDescription,
    content,
    coverImageUrl,
    imageUrls,
    gpxUrl: gpxUrls[0] ?? null,
    gpxUrls,
    region,
    distanceKm: telemetry.distanceKm,
    elevationGainM: telemetry.elevationGainM,
    difficulty: telemetry.difficulty,
    surface: telemetry.surface,
    parsedGpx: null,
  };
}

function pickRicherText(
  directValue: string | null,
  jinaValue: string | null,
): string | null {
  const directTrimmed = directValue?.trim() ?? "";
  const jinaTrimmed = jinaValue?.trim() ?? "";
  if (!directTrimmed && !jinaTrimmed) return null;
  if (!directTrimmed) return jinaTrimmed;
  if (!jinaTrimmed) return directTrimmed;
  return jinaTrimmed.length > directTrimmed.length ? jinaTrimmed : directTrimmed;
}

/**
 * Deterministycznie scala częściowe metadane z bezpośredniego HTML z danymi z Jina AI Reader.
 */
export function mergeTrailMetadata(
  direct: ImportedTrailMetadata,
  jina: ImportedTrailMetadata,
): ImportedTrailMetadata {
  const imageUrls = Array.from(new Set([...direct.imageUrls, ...jina.imageUrls]));
  const gpxUrls = Array.from(new Set([...direct.gpxUrls, ...jina.gpxUrls]));

  return {
    sourceUrl: direct.sourceUrl,
    sourceName: direct.sourceName ?? jina.sourceName,
    title: pickRicherText(direct.title, jina.title),
    shortDescription: pickRicherText(
      direct.shortDescription,
      jina.shortDescription,
    ),
    content: pickRicherText(direct.content, jina.content),
    coverImageUrl:
      direct.coverImageUrl ?? jina.coverImageUrl ?? imageUrls[0] ?? null,
    imageUrls,
    gpxUrl: gpxUrls[0] ?? null,
    gpxUrls,
    region: direct.region ?? jina.region,
    distanceKm: direct.distanceKm ?? jina.distanceKm,
    elevationGainM: direct.elevationGainM ?? jina.elevationGainM,
    difficulty: direct.difficulty ?? jina.difficulty,
    surface: direct.surface ?? jina.surface,
    parsedGpx: null,
    importMethod: "jina-enriched",
  };
}

async function readResponseTextWithLimit(
  response: Response,
  maxBytes: number,
  resourceLabel = "Docelowa strona",
  limitLabel = "2 MB",
  oversizeStatusCode: 422 | 502 = 422,
): Promise<string> {
  const contentLengthHeader = response.headers.get("content-length");
  if (contentLengthHeader) {
    const declaredLength = Number(contentLengthHeader);
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      throw new UrlImportError(
        `${resourceLabel} przekracza maksymalny limit rozmiaru (${limitLabel}).`,
        oversizeStatusCode,
      );
    }
  }

  if (!response.body) {
    const text = await response.text();
    if (Buffer.byteLength(text, "utf8") > maxBytes) {
      throw new UrlImportError(
        `${resourceLabel} przekracza maksymalny limit rozmiaru (${limitLabel}).`,
        oversizeStatusCode,
      );
    }
    return text;
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;

    totalBytes += value.byteLength;
    if (totalBytes > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new UrlImportError(
        `${resourceLabel} przekracza maksymalny limit rozmiaru (${limitLabel}).`,
        oversizeStatusCode,
      );
    }
    chunks.push(value);
  }

  return Buffer.concat(chunks).toString("utf8");
}

function isRedirectStatus(status: number): boolean {
  return (
    status === 301 ||
    status === 302 ||
    status === 303 ||
    status === 307 ||
    status === 308
  );
}

interface FetchSafeExternalTextConfig {
  accept: string;
  headers?: Record<string, string>;
  maxBytes: number;
  timeoutMs: number;
  fetchFn: typeof fetch;
  resolveDns: DnsResolver;
  resourceLabel: string;
  limitLabel: string;
  allowedContentTypes?: readonly string[];
  oversizeStatusCode?: 422 | 502;
  serviceLabel?: string;
}

async function fetchSafeExternalText(
  rawUrl: string,
  config: FetchSafeExternalTextConfig,
): Promise<{ finalUrl: URL; text: string }> {
  let currentUrl = validateSafeExternalUrl(rawUrl);
  const initialOrigin = currentUrl.origin;
  const requestHeaders: Record<string, string> = {
    Accept: config.accept,
    "Accept-Language": "pl-PL,pl;q=0.9,en;q=0.8",
    "User-Agent":
      "SzlakiRoweroweBot/1.0 (+https://szlaki-rowerowe.vercel.app)",
    ...config.headers,
  };
  const timeoutSeconds = Math.max(1, Math.round(config.timeoutMs / 1000));
  const serviceLabel = config.serviceLabel ?? "zewnętrznego serwera";
  let response: Response | null = null;

  for (
    let redirectCount = 0;
    redirectCount <= MAX_REDIRECTS;
    redirectCount += 1
  ) {
    await assertSafeResolvedHost(currentUrl, config.resolveDns);

    try {
      response = await config.fetchFn(currentUrl.toString(), {
        method: "GET",
        redirect: "manual",
        signal: AbortSignal.timeout(config.timeoutMs),
        headers: { ...requestHeaders },
      });
    } catch (error) {
      if (
        error instanceof SsrfBlockedError ||
        error instanceof UrlImportError
      ) {
        throw error;
      }
      if (error instanceof Error && error.name === "TimeoutError") {
        throw new InternalUpstreamImportError(
          `Przekroczono czas oczekiwania (${timeoutSeconds}s) na odpowiedź ${serviceLabel}.`,
          502,
          { fallbackEligible: true },
        );
      }
      throw new InternalUpstreamImportError(
        config.serviceLabel
          ? `Nie udało się połączyć z usługą ${config.serviceLabel}.`
          : "Nie udało się pobrać strony z podanego adresu URL.",
        502,
        { fallbackEligible: true },
      );
    }

    if (isRedirectStatus(response.status)) {
      const location = response.headers.get("location");
      if (!location) {
        throw new UrlImportError(
          "Serwer zwrócił przekierowanie bez nagłówka Location.",
          502,
        );
      }
      if (redirectCount === MAX_REDIRECTS) {
        throw new UrlImportError(
          "Zbyt wiele przekierowań podanego adresu URL.",
          502,
        );
      }
      let nextRaw: string;
      try {
        nextRaw = new URL(location, currentUrl).toString();
      } catch {
        throw new UrlImportError(
          "Serwer zwrócił nieprawidłowy nagłówek Location w przekierowaniu.",
          502,
        );
      }
      const nextUrl = validateSafeExternalUrl(nextRaw);
      if (nextUrl.origin !== initialOrigin) {
        for (const key of Object.keys(requestHeaders)) {
          if (key.toLowerCase() === "authorization") {
            delete requestHeaders[key];
          }
        }
      }
      currentUrl = nextUrl;
      continue;
    }

    break;
  }

  if (!response) {
    throw new UrlImportError(`Brak odpowiedzi z ${serviceLabel}.`, 502);
  }

  if (!response.ok) {
    const status = response.status;
    const fallbackEligible = status === 403 || status === 429 || status >= 500;
    throw new InternalUpstreamImportError(
      config.serviceLabel
        ? `Usługa ${config.serviceLabel} zwróciła błąd HTTP ${status}.`
        : `Zewnętrzny serwer zwrócił błąd HTTP ${status}.`,
      502,
      { upstreamStatus: status, fallbackEligible },
    );
  }

  if (config.allowedContentTypes) {
    const contentType =
      response.headers.get("content-type")?.toLowerCase() ?? "";
    if (
      contentType &&
      !config.allowedContentTypes.some((allowed) =>
        contentType.includes(allowed),
      )
    ) {
      throw new UrlImportError(
        `Podany adres nie zwraca strony HTML (${contentType}).`,
        422,
      );
    }
  }

  const text = await readResponseTextWithLimit(
    response,
    config.maxBytes,
    config.resourceLabel,
    config.limitLabel,
    config.oversizeStatusCode ?? 422,
  );

  return { finalUrl: currentUrl, text };
}

function buildJinaRequestUrl(baseUrl: URL, targetUrl: URL): URL {
  const normalizedBase = `${baseUrl.toString().replace(/\/+$/, "")}/`;
  return validateSafeExternalUrl(`${normalizedBase}${targetUrl.toString()}`);
}

interface FetchFromJinaReaderConfig {
  fetchFn: typeof fetch;
  resolveDns: DnsResolver;
  jinaTimeoutMs: number;
  jinaApiKey?: string;
  jinaBaseUrl?: string;
}

async function fetchFromJinaReader(
  targetUrl: URL,
  config: FetchFromJinaReaderConfig,
): Promise<ImportedTrailMetadata> {
  const baseUrl = validateSafeExternalUrl(
    config.jinaBaseUrl ?? DEFAULT_JINA_BASE_URL,
  );
  const requestUrl = buildJinaRequestUrl(baseUrl, targetUrl);

  const headers: Record<string, string> = {
    "X-With-Links-Summary": "true",
    "X-With-Images-Summary": "true",
  };
  const rawApiKey =
    config.jinaApiKey !== undefined
      ? config.jinaApiKey
      : process.env.JINA_API_KEY;
  const apiKey = rawApiKey?.trim();
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
  }

  const { text: rawJson } = await fetchSafeExternalText(requestUrl.toString(), {
    accept: "application/json",
    headers,
    maxBytes: MAX_RESPONSE_BYTES,
    timeoutMs: config.jinaTimeoutMs,
    fetchFn: config.fetchFn,
    resolveDns: config.resolveDns,
    resourceLabel: "Odpowiedź usługi Jina Reader",
    limitLabel: "2 MB",
    oversizeStatusCode: 502,
    serviceLabel: "Jina Reader",
  });

  return extractTrailMetadataFromJinaResponse(rawJson, targetUrl.toString());
}

/**
 * Bezpiecznie pobiera zewnętrzną stronę (tryb hybrydowy: direct-first z automatycznym
 * fallbackiem/wzbogacaniem przez Jina AI Reader lub tryb jawny `direct` / `jina`).
 * Ochrona SSRF/DNS wykonywana jest ZAWSZE przed pierwszym żądaniem (w każdym trybie),
 * a pliki GPX (limit 5 MB) pobierane są wyłącznie bezpośrednio.
 */
export async function importTrailFromUrl(
  rawUrl: string,
  options?: ImportUrlOptions,
): Promise<ImportedTrailMetadata> {
  const mode: ImportMode = options?.mode ?? "auto";
  const fetchFn = options?.fetchFn ?? fetch;
  const resolveDns = options?.resolveDns ?? defaultDnsResolver;
  const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const jinaTimeoutMs = options?.jinaTimeoutMs ?? DEFAULT_JINA_TIMEOUT_MS;

  const validatedTargetUrl = validateSafeExternalUrl(rawUrl);
  await assertSafeResolvedHost(validatedTargetUrl, resolveDns);

  let metadata: ImportedTrailMetadata;
  let importMethod: ImportMethod;

  if (mode === "jina") {
    metadata = await fetchFromJinaReader(validatedTargetUrl, {
      fetchFn,
      resolveDns,
      jinaTimeoutMs,
      jinaApiKey: options?.jinaApiKey,
      jinaBaseUrl: options?.jinaBaseUrl,
    });
    importMethod = "jina-direct";
  } else {
    let directMetadata: ImportedTrailMetadata | null = null;
    let fallbackMetadata: ImportedTrailMetadata | null = null;

    try {
      const { finalUrl, text: html } = await fetchSafeExternalText(
        validatedTargetUrl.toString(),
        {
          accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8",
          maxBytes: MAX_RESPONSE_BYTES,
          timeoutMs,
          fetchFn,
          resolveDns,
          resourceLabel: "Docelowa strona",
          limitLabel: "2 MB",
          allowedContentTypes: [
            "text/html",
            "application/xhtml+xml",
            "text/plain",
          ],
          oversizeStatusCode: 422,
        },
      );
      directMetadata = extractTrailMetadataFromHtml(html, finalUrl.toString());
    } catch (error) {
      if (
        mode === "auto" &&
        error instanceof InternalUpstreamImportError &&
        error.fallbackEligible
      ) {
        fallbackMetadata = await fetchFromJinaReader(validatedTargetUrl, {
          fetchFn,
          resolveDns,
          jinaTimeoutMs,
          jinaApiKey: options?.jinaApiKey,
          jinaBaseUrl: options?.jinaBaseUrl,
        });
      } else {
        throw error;
      }
    }

    if (fallbackMetadata) {
      metadata = fallbackMetadata;
      importMethod = "jina-fallback";
    } else if (
      directMetadata &&
      mode === "auto" &&
      isThinTrailMetadata(directMetadata)
    ) {
      const targetForJina = validateSafeExternalUrl(directMetadata.sourceUrl);
      try {
        const jinaMetadata = await fetchFromJinaReader(targetForJina, {
          fetchFn,
          resolveDns,
          jinaTimeoutMs,
          jinaApiKey: options?.jinaApiKey,
          jinaBaseUrl: options?.jinaBaseUrl,
        });
        metadata = mergeTrailMetadata(directMetadata, jinaMetadata);
        importMethod = "jina-enriched";
      } catch (error) {
        if (error instanceof SsrfBlockedError) {
          throw error;
        }
        metadata = directMetadata;
        importMethod = "direct";
      }
    } else if (directMetadata) {
      metadata = directMetadata;
      importMethod = "direct";
    } else {
      throw new UrlImportError(
        "Nie udało się pobrać strony z podanego adresu URL.",
        502,
      );
    }
  }

  let parsedGpx: ParsedGpxResult | null = null;
  const gpxCandidates =
    metadata.gpxUrls.length > 0
      ? metadata.gpxUrls
      : metadata.gpxUrl
        ? [metadata.gpxUrl]
        : [];

  for (const candidateUrl of gpxCandidates) {
    try {
      const { text: gpxXml } = await fetchSafeExternalText(candidateUrl, {
        accept: "application/gpx+xml,application/xml,text/xml;q=0.9,*/*;q=0.8",
        maxBytes: MAX_GPX_RESPONSE_BYTES,
        timeoutMs,
        fetchFn,
        resolveDns,
        resourceLabel: "Plik GPX",
        limitLabel: "5 MB",
      });
      parsedGpx = parseGpx(gpxXml);
      break;
    } catch {
      // Błąd pobrania/SSRF/limitu/parsowania GPX nie przerywa importu metadanych.
    }
  }

  return {
    ...metadata,
    parsedGpx,
    importMethod,
  };
}
