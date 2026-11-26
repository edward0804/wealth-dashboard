import { describe, expect, it } from "vitest";
import { computeModel } from "../src/core/model";
import {
  buildPlainTextReportSummary,
  computeMonthReportStats,
  getAvailableReportMonths
} from "../src/core/report";
import {
  XIRR_BENCH_LIST,
  computePerTickerXirr,
  computeXirrComparison,
  simulateShadowBenchmark
} from "../src/core/xirr-analysis";
import { buildDemoDashboardPayload } from "../src/services/demo";

describe("XIRR comparison and monthly report engine", () => {
  const fixedNow = new Date(2026, 5, 15);
  const todayIso = "2026-06-15";
  const demo = buildDemoDashboardPayload(fixedNow);
  const model = computeModel(demo.sheets, demo.overviewFormulas, { today: fixedNow });

  it("computes money-weighted XIRR and all 5 shadow benchmark results across HIST_ALL and TRADES_ALL", () => {
    const histCmp = computeXirrComparison(model, "HIST_ALL", todayIso);
    expect(histCmp.effectiveScope).toBe("HIST_ALL");
    expect(histCmp.curveBase.length).toBeGreaterThan(2);
    for (const b of XIRR_BENCH_LIST) {
      expect(histCmp.benchResults[b.key]).toBeDefined();
    }
    expect(typeof histCmp.portXirrPct).toBe("number");

    const tradeCmp = computeXirrComparison(model, "TRADES_ALL", todayIso);
    expect(tradeCmp.effectiveScope).toBe("TRADES_ALL");
    expect(tradeCmp.externalFlowCount).toBe(6);

    const noHistModel = { ...model, history: [] };
    const fallbackCmp = computeXirrComparison(noHistModel, "HIST_ALL", todayIso);
    expect(fallbackCmp.effectiveScope).toBe("TRADES_ALL");
  });

  it("computes sorted per-ticker XIRR metrics", () => {
    const rows = computePerTickerXirr(model, todayIso);
    expect(rows.length).toBeGreaterThanOrEqual(4);
    expect(rows.map((r) => r.sym)).toContain("TPE:0050");
    expect(rows.map((r) => r.sym)).toContain("VT");
    for (let i = 1; i < rows.length; i++) {
      expect((rows[i - 1].sortMetric ?? -999) >= (rows[i].sortMetric ?? -999)).toBe(true);
    }
  });

  it("generates available months, monthly stats, and masked/unmasked text report summaries", () => {
    const months = getAvailableReportMonths(model, todayIso);
    expect(months[0]).toBe("2026-06");
    expect(months).toContain("2025-08");

    const stats = computeMonthReportStats(model, "2026-02", todayIso);
    expect(stats.ym).toBe("2026-02");
    expect(stats.twBuy).toBe(169200);
    expect(stats.trades).toHaveLength(1);
    expect(stats.endVal).toBeGreaterThan(stats.startVal);

    const plainShown = buildPlainTextReportSummary(model, "2026-02", false);
    const plainHidden = buildPlainTextReportSummary(model, "2026-02", true);
    expect(plainShown).toContain("2026-02 個人財務與資產配置月報");
    expect(plainShown).toContain("NT$169,200");
    expect(plainHidden).toContain("NT$ ****");
    expect(plainHidden).toContain("USD ****");
    expect(plainHidden).not.toContain("NT$169,200");
  });

  it("marks benchmarks unavailable when quotes are missing instead of fabricating 100 TWD prices, and prevents negative shadow shares", () => {
    const emptyBh = {
      hasCache: false,
      getFx: () => 32.5,
      getTwdPrice: () => null
    };
    const missingSim = simulateShadowBenchmark(
      [{ iso: "2025-06-01", investTwd: 100000 }],
      ["2025-06-01", "2026-06-01"],
      "2026-06-01",
      "VOO",
      emptyBh
    );
    expect(missingSim.unavailable).toBe(true);
    expect(missingSim.xirrPct).toBeNull();
    expect(missingSim.endVal).toBe(0);

    const missingBlend = simulateShadowBenchmark(
      [{ iso: "2025-06-01", investTwd: 100000 }],
      ["2025-06-01", "2026-06-01"],
      "2026-06-01",
      "BLEND_50_50",
      emptyBh
    );
    expect(missingBlend.unavailable).toBe(true);
    expect(missingBlend.xirrPct).toBeNull();

    // Large withdrawal exceeding shadow benchmark value must clamp at 0 instead of going short
    const flatBh = {
      hasCache: true,
      getFx: () => 32.0,
      getTwdPrice: () => 100
    };
    const overWithdraw = simulateShadowBenchmark(
      [
        { iso: "2025-01-01", investTwd: 10000 },
        { iso: "2025-06-01", investTwd: -50000 }
      ],
      ["2025-01-01", "2025-06-01", "2026-01-01"],
      "2026-01-01",
      "TPE:0050",
      flatBh
    );
    expect(overWithdraw.unavailable).toBe(false);
    expect(overWithdraw.endVal).toBeGreaterThanOrEqual(0);
    expect(overWithdraw.valAtIso.get("2025-06-01")).toBe(0);
  });

  it("filters HIST_30 by calendar days instead of row count and handles reversed history in monthly reports", () => {
    const sparseModel = {
      ...model,
      history: [
        { date: "2025/08/15", dateIso: "2025-08-15", tw: 400000, us: 300000, total: 900000 },
        { date: "2026/05/01", dateIso: "2026-05-01", tw: 500000, us: 400000, total: 1100000 },
        { date: "2026/05/20", dateIso: "2026-05-20", tw: 520000, us: 410000, total: 1150000 },
        { date: "2026/06/15", dateIso: "2026-06-15", tw: 550000, us: 450000, total: 1220000 }
      ]
    };

    // Cutoff for 30 calendar days from 2026-06-15 is 2026-05-16 -> must exclude 2025-08-15 & 2026-05-01
    const cmp30 = computeXirrComparison(sparseModel, "HIST_30", "2026-06-15");
    expect(cmp30.startIso).toBe("2026-05-20");
    expect(cmp30.endIso).toBe("2026-06-15");
    expect(cmp30.curveBase.map((c) => c.iso)).toEqual(["2026-05-20", "2026-06-15"]);

    // Reversed history rows must still produce identical monthly report stats
    const reversedModel = {
      ...model,
      history: model.history.slice().reverse()
    };
    const normalStats = computeMonthReportStats(model, "2026-02", todayIso);
    const reversedStats = computeMonthReportStats(reversedModel, "2026-02", todayIso);
    expect(reversedStats.startVal).toBe(normalStats.startVal);
    expect(reversedStats.endVal).toBe(normalStats.endVal);
    expect(reversedStats.deltaVal).toBe(normalStats.deltaVal);
    expect(reversedStats.ddPct).toBeCloseTo(normalStats.ddPct, 6);

    // Historical month XIRR (2026-02) must be bounded to 2026-02, unaffected by later 2026-06 jumps
    const mutatedFutureModel = {
      ...model,
      history: model.history.map((p) =>
        p.dateIso > "2026-02-28" ? { ...p, tw: p.tw * 5, us: p.us * 5, total: p.total * 5 } : p
      )
    };
    const boundedStats = computeMonthReportStats(mutatedFutureModel, "2026-02", todayIso);
    expect(boundedStats.portXirrPct).toBe(normalStats.portXirrPct);
  });
});
