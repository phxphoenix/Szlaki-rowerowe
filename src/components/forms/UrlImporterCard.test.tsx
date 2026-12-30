import { render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UrlImporterCard } from "@/components/forms/UrlImporterCard";
import type { ImportedTrailMetadata } from "@/lib/importer/scraper";

function buildMetadata(
  overrides: Partial<ImportedTrailMetadata> = {},
): ImportedTrailMetadata {
  return {
    sourceUrl: "https://slaskie.travel/route/1019753",
    sourceName: "SLASKIE.travel",
    title: "Pętla Pogorii",
    shortDescription: "Malownicza trasa wokół jezior Pogoria.",
    content: "Pełny opis trasy rowerowej.",
    coverImageUrl: "https://slaskie.travel/media/cover.jpg",
    imageUrls: ["https://slaskie.travel/media/cover.jpg"],
    gpxUrl: "https://slaskie.travel/download/route/gpx/1019753",
    gpxUrls: ["https://slaskie.travel/download/route/gpx/1019753"],
    region: "slaskie",
    distanceKm: 23.4,
    elevationGainM: 120,
    difficulty: "easy",
    surface: "asphalt",
    parsedGpx: null,
    importMethod: "direct",
    ...overrides,
  };
}

describe("UrlImporterCard", () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    fetchMock.mockReset();
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("sends mode: 'auto' by default when deep-mode checkbox is unchecked and renders standard summary for direct import", async () => {
    const user = userEvent.setup({ delay: null });
    const onImport = vi.fn();
    const payload = buildMetadata({ importMethod: "direct" });

    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => payload,
    });

    render(<UrlImporterCard onImport={onImport} />);

    const checkbox = screen.getByRole("checkbox", {
      name: /Tryb głęboki \(Jina Reader \/ strony JS\)/i,
    }) as HTMLInputElement;
    expect(checkbox.checked).toBe(false);

    const urlInput = screen.getByLabelText(/Adres URL strony ze szlakiem/i);
    await user.type(urlInput, "  https://slaskie.travel/route/1019753  ");
    await user.click(
      screen.getByRole("button", { name: /Pobierz dane ze strony/i }),
    );

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    const [calledUrl, calledInit] = fetchMock.mock.calls[0] as [
      string,
      RequestInit,
    ];
    expect(calledUrl).toBe("/api/import-url");
    expect(calledInit.method).toBe("POST");
    expect(JSON.parse(String(calledInit.body))).toEqual({
      url: "https://slaskie.travel/route/1019753",
      mode: "auto",
    });

    expect(onImport).toHaveBeenCalledWith(payload);
    const status = await screen.findByRole("status");
    expect(status).toHaveTextContent(/Pobrano ze strony:/i);
    expect(status).not.toHaveTextContent(/Jina Reader/i);
  });

  it("sends mode: 'jina' when deep-mode checkbox is checked and displays Jina status note for jina-direct", async () => {
    const user = userEvent.setup({ delay: null });
    const onImport = vi.fn();
    const payload = buildMetadata({ importMethod: "jina-direct" });

    fetchMock.mockResolvedValueOnce({
      ok: true,
      status: 200,
      json: async () => payload,
    });

    render(<UrlImporterCard onImport={onImport} />);

    const checkbox = screen.getByLabelText(
      /Tryb głęboki \(Jina Reader \/ strony JS\)/i,
    ) as HTMLInputElement;
    await user.click(checkbox);
    expect(checkbox.checked).toBe(true);

    const urlInput = screen.getByLabelText(/Adres URL strony ze szlakiem/i);
    await user.type(urlInput, "https://example.com/spa-trail");
    await user.click(
      screen.getByRole("button", { name: /Pobierz dane ze strony/i }),
    );

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    const [, calledInit] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(JSON.parse(String(calledInit.body))).toEqual({
      url: "https://example.com/spa-trail",
      mode: "jina",
    });

    expect(onImport).toHaveBeenCalledWith(payload);
    const status = await screen.findByRole("status");
    expect(status).toHaveTextContent(/Pobrano ze strony:/i);
    expect(status).toHaveTextContent(/Jina Reader/i);
    expect(status).toHaveTextContent(/tryb głęboki/i);
  });

  it.each([
    {
      importMethod: "jina-fallback" as const,
      expectedPattern: /fallback Jina Reader/i,
    },
    {
      importMethod: "jina-enriched" as const,
      expectedPattern: /uzupełniono przez Jina Reader/i,
    },
  ])(
    "displays concise Polish status note for $importMethod",
    async ({ importMethod, expectedPattern }) => {
      const user = userEvent.setup({ delay: null });
      const onImport = vi.fn();

      fetchMock.mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => buildMetadata({ importMethod }),
      });

      render(<UrlImporterCard onImport={onImport} />);

      await user.type(
        screen.getByLabelText(/Adres URL strony ze szlakiem/i),
        "https://example.com/trail",
      );
      await user.click(
        screen.getByRole("button", { name: /Pobierz dane ze strony/i }),
      );

      const status = await screen.findByRole("status");
      expect(status).toHaveTextContent(expectedPattern);
    },
  );

  it("submits with Enter key and disables input, checkbox, and button while loading", async () => {
    const user = userEvent.setup({ delay: null });
    const onImport = vi.fn();

    let resolveFetch!: (value: unknown) => void;
    fetchMock.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveFetch = resolve;
        }),
    );

    render(<UrlImporterCard onImport={onImport} />);

    const urlInput = screen.getByLabelText(
      /Adres URL strony ze szlakiem/i,
    ) as HTMLInputElement;
    const checkbox = screen.getByLabelText(
      /Tryb głęboki \(Jina Reader \/ strony JS\)/i,
    ) as HTMLInputElement;

    await user.click(checkbox);
    await user.type(urlInput, "https://example.com/enter-trail{Enter}");

    const loadingButton = screen.getByRole("button", { name: /Pobieranie/i });
    expect(loadingButton).toBeDisabled();
    expect(checkbox).toBeDisabled();
    expect(urlInput).toBeDisabled();

    resolveFetch({
      ok: true,
      status: 200,
      json: async () => buildMetadata({ importMethod: "jina-direct" }),
    });

    await waitFor(() => {
      expect(
        screen.getByRole("button", { name: /Pobierz dane ze strony/i }),
      ).not.toBeDisabled();
    });
    expect(checkbox).not.toBeDisabled();
    expect(urlInput).not.toBeDisabled();
  });

  it("shows validation error when URL is empty without calling fetch", async () => {
    const user = userEvent.setup({ delay: null });
    const onImport = vi.fn();

    render(<UrlImporterCard onImport={onImport} />);

    await user.click(
      screen.getByRole("button", { name: /Pobierz dane ze strony/i }),
    );

    expect(fetchMock).not.toHaveBeenCalled();
    expect(onImport).not.toHaveBeenCalled();
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent(/Wklej adres URL strony ze szlakiem/i);
  });

  it("handles API HTTP errors, invalid response shapes, and network failures gracefully", async () => {
    const user = userEvent.setup({ delay: null });
    const onImport = vi.fn();

    fetchMock
      .mockResolvedValueOnce({
        ok: false,
        status: 400,
        json: async () => ({ error: "Niedozwolony adres lokalny (SSRF)." }),
      })
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({ unexpected: true }),
      })
      .mockRejectedValueOnce(new Error("Network failure"));

    render(<UrlImporterCard onImport={onImport} />);

    const urlInput = screen.getByLabelText(/Adres URL strony ze szlakiem/i);
    const submitButton = screen.getByRole("button", {
      name: /Pobierz dane ze strony/i,
    });

    await user.type(urlInput, "http://127.0.0.1/secret");
    await user.click(submitButton);

    expect(await screen.findByRole("alert")).toHaveTextContent(
      /Niedozwolony adres lokalny \(SSRF\)\./i,
    );
    expect(onImport).not.toHaveBeenCalled();

    await user.clear(urlInput);
    await user.type(urlInput, "https://example.com/weird");
    await user.click(submitButton);

    expect(await screen.findByRole("alert")).toHaveTextContent(
      /Serwer zwrócił nieoczekiwany format odpowiedzi/i,
    );
    expect(onImport).not.toHaveBeenCalled();

    await user.clear(urlInput);
    await user.type(urlInput, "https://example.com/offline");
    await user.click(submitButton);

    expect(await screen.findByRole("alert")).toHaveTextContent(
      /Wystąpił błąd połączenia podczas pobierania danych ze strony/i,
    );
    expect(onImport).not.toHaveBeenCalled();
  });
});
