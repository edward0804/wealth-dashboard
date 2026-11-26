import { describe, expect, it } from "vitest";
import { parseBenchmarkSeries } from "../src/core/benchmark";

describe("parseBenchmarkSeries", () => {
  it("performs step-function binary search lookup and converts USD benchmarks to TWD", () => {
    const rows = [
      ["TPE:0050", "Close", "VT", "Close", "VOO", "Close", "QQQ", "Close", "USDTWD", "Close"],
      ["", "", "", "", "", "", "", "", "", ""],
      ["2026-01-01", "180", "2026-01-01", "110", "", "", "", "", "2026-01-01", "32.0"],
      ["2026-02-01", "200", "2026-02-01", "120", "", "", "", "", "2026-02-01", "33.0"]
    ];

    const bench = parseBenchmarkSeries(rows, 32.5, [], {});
    expect(bench.getFx("2026-01-15")).toBe(32.0);
    expect(bench.getTwdPrice("TPE:0050", "2026-01-15")).toBe(180);
    expect(bench.getTwdPrice("VT", "2026-01-15")).toBeCloseTo(110 * 32.0, 6);
    expect(bench.getTwdPrice("VT", "2026-02-10")).toBeCloseTo(120 * 33.0, 6);
  });

  it("populates all fallback trade anchors when cache is empty and deduplicates same-day entries", () => {
    const emptyBenchRows = [
      ["TPE:0050", "Close", "VT", "Close", "VOO", "Close", "QQQ", "Close", "USDTWD", "Close"],
      ["", "", "", "", "", "", "", "", "", ""]
    ];
    const tradeAnchors = [
      { dateIso: "2026-03-01", pxNum: 60, sym: "TPE:0050", splitMult: 1 },
      { dateIso: "2026-01-01", pxNum: 50, sym: "TPE:0050", splitMult: 1 },
      { dateIso: "2026-02-01", pxNum: 55, sym: "TPE:0050", splitMult: 1 },
      // Same-day duplicate on 2026-02-01 (later entry overrides)
      { dateIso: "2026-02-01", pxNum: 56, sym: "TPE:0050", splitMult: 1 }
    ];

    const bench = parseBenchmarkSeries(emptyBenchRows, 32.0, tradeAnchors, {});
    expect(bench.getTwdPrice("TPE:0050", "2026-01-15")).toBe(50);
    expect(bench.getTwdPrice("TPE:0050", "2026-02-15")).toBe(56);
    expect(bench.getTwdPrice("TPE:0050", "2026-03-15")).toBe(60);
    // Symbol with zero data returns null cleanly
    expect(bench.getTwdPrice("VOO", "2026-02-15")).toBeNull();
  });
});
