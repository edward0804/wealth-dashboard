import { describe, expect, it, vi } from "vitest";
import { sanitizeExternalUrl } from "../src/utils/storage";
import {
  PwaCloudApiError,
  encodePairingCode,
  formatMaskedExecUrl,
  hasPwaCloudBridge,
  parsePairingCode,
  postPwaCloudApi,
  validateAppsScriptExecUrl
} from "../src/services/pairing";

describe("PWA pairing bridge utilities", () => {
  const validExecUrl =
    "https://script.google.com/macros/s/AKfycbxMockDeployId1234567890abcdef/exec";
  const validToken = "0123456789abcdef0123456789abcdef";

  it("validates official Apps Script /exec URLs and rejects /dev or invalid hosts", () => {
    expect(validateAppsScriptExecUrl(`  ${validExecUrl}?v=1  `)).toBe(`${validExecUrl}?v=1`);
    expect(() =>
      validateAppsScriptExecUrl("https://script.google.com/macros/s/abc/dev")
    ).toThrow(/\/dev/);
    expect(() =>
      validateAppsScriptExecUrl("https://script.google.com/home/projects/abc/edit")
    ).toThrow(/\/exec/);
    expect(() => validateAppsScriptExecUrl("https://evil.example.com/exec")).toThrow(
      /script\.google\.com/
    );
  });

  it("roundtrips WDB1 pairing codes with tolerance for quotes and whitespace", () => {
    const code = encodePairingCode(validExecUrl, validToken);
    expect(code.startsWith("WDB1:")).toBe(true);

    const messyInput = `  "${code.slice(0, 18)}\n  ${code.slice(18)}"  `;
    expect(parsePairingCode(messyInput)).toEqual({
      apiUrl: validExecUrl,
      apiToken: validToken
    });

    expect(() => encodePairingCode(validExecUrl, "short")).toThrow(/金鑰/);
    expect(() => parsePairingCode("WDB1:not-base64!!!")).toThrow(/格式不正確/);
  });

  it("masks long exec URLs and inspects bridge readiness & custom error flags", () => {
    expect(formatMaskedExecUrl("")).toBe("");
    expect(formatMaskedExecUrl("https://script.google.com/a/exec")).toBe(
      "https://script.google.com/a/exec"
    );
    const masked = formatMaskedExecUrl(validExecUrl);
    expect(masked).toContain("...");
    expect(masked.length).toBe(32 + 3 + 18);

    expect(hasPwaCloudBridge({ apiUrl: validExecUrl, apiToken: validToken })).toBe(true);
    expect(hasPwaCloudBridge({ apiUrl: validExecUrl, apiToken: "" })).toBe(false);

    const err = new PwaCloudApiError("unauth", { isUnauthorized: true });
    expect(err.isUnauthorized).toBe(true);
    expect(err.isMissingConfig).toBe(false);
  });

  it("posts cloud API requests with cache: 'no-store' to prevent stale Safari/WebKit responses", async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => ({
      status: 200,
      text: async () => JSON.stringify({ ok: true, updatedAt: "2026-11-26 23:45:00" })
    }));
    vi.stubGlobal("fetch", fetchMock);
    try {
      const res = await postPwaCloudApi<{ ok: boolean; updatedAt: string }>(
        { apiUrl: validExecUrl, apiToken: validToken },
        "getPortfolioPayload"
      );
      expect(res.ok).toBe(true);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const init = fetchMock.mock.calls[0][1];
      expect(init?.method).toBe("POST");
      expect(init?.cache).toBe("no-store");
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("sanitizes external URLs to allow only https: or '#' and blocks javascript:/data: URIs", () => {
    expect(sanitizeExternalUrl("https://docs.google.com/spreadsheets/d/abc/edit")).toBe(
      "https://docs.google.com/spreadsheets/d/abc/edit"
    );
    expect(sanitizeExternalUrl("#")).toBe("#");
    expect(sanitizeExternalUrl("#demo")).toBe("#");
    expect(sanitizeExternalUrl("javascript:alert(1)")).toBe("#");
    expect(sanitizeExternalUrl("  JaVaScRiPt:alert(document.cookie) ")).toBe("#");
    expect(sanitizeExternalUrl("data:text/html,<script>alert(1)</script>")).toBe("#");
    expect(sanitizeExternalUrl("http://insecure.example.com/sheet")).toBe("#");
    expect(sanitizeExternalUrl(null)).toBe("#");
  });

  it("aborts and rejects with timeout PwaCloudApiError when cloud fetch hangs", async () => {
    let observedSignal: AbortSignal | undefined;
    const hangingFetch = vi.fn((_url: string, init?: RequestInit) => {
      observedSignal = init?.signal ?? undefined;
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(new DOMException("Aborted", "AbortError"));
        });
      });
    });
    vi.stubGlobal("fetch", hangingFetch);
    try {
      await expect(
        postPwaCloudApi(
          { apiUrl: validExecUrl, apiToken: validToken },
          "getPortfolioPayload",
          {},
          { timeoutMs: 25 }
        )
      ).rejects.toMatchObject({
        name: "PwaCloudApiError",
        isTimeout: true
      });
      expect(observedSignal?.aborted).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
