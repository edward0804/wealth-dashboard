import { describe, expect, it } from "vitest";
import { computeModel } from "../src/core/model";
import {
  computeLeveragePlan,
  computeRebalancePlan,
  getDefaultMonthlyInvestTwd
} from "../src/core/rebalance";
import { buildDemoDashboardPayload } from "../src/services/demo";

describe("rebalance engine", () => {
  const fixedNow = new Date(2026, 5, 15);
  const demo = buildDemoDashboardPayload(fixedNow);
  const model = computeModel(demo.sheets, demo.overviewFormulas, { today: fixedNow });

  it("resolves default monthly invest from allocations or falls back cleanly", () => {
    expect(getDefaultMonthlyInvestTwd(model)).toBe(50000);
    const customModel = {
      ...model,
      allocations: [
        { name: "定期定額投資台股", amount: 22000, pct: 20, note: "" },
        { name: "定期定額投資美股", amount: 18500, pct: 18, note: "" },
        { name: "本月結餘", amount: 10000, pct: 10, note: "" }
      ]
    };
    expect(getDefaultMonthlyInvestTwd(customModel)).toBe(40500);
  });

  it("keeps zero sells and sums inflows accurately in inflow mode", () => {
    const plan = computeRebalancePlan(
      model,
      { twPct: 50, usPct: 40, cashPct: 10, targetLev: 1.0, mode: "inflow", newCashTwd: 40000 },
      "2026-06-15"
    );

    expect(plan.isSumOk).toBe(true);
    expect(plan.inflowAmtTwd).toBe(40000);
    expect(plan.postTotalTwd).toBe(model.totalAssets + 40000);
    for (const cat of ["台股", "美股", "現金"] as const) {
      expect(plan.catDelta[cat]).toBeGreaterThanOrEqual(0);
    }
    const totalDelta = plan.catDelta["台股"] + plan.catDelta["美股"] + plan.catDelta["現金"];
    expect(totalDelta).toBeCloseTo(40000, 4);
    for (const row of plan.orderRows) {
      expect(row.deltaTwd).toBeGreaterThanOrEqual(0);
    }
  });

  it("normalizes non-100 weights and produces net-zero buy/sell deltas in rebalance mode", () => {
    const plan = computeRebalancePlan(
      model,
      { twPct: 40, usPct: 40, cashPct: 0, targetLev: 1.0, mode: "rebalance", newCashTwd: 50000 },
      "2026-06-15"
    );

    expect(plan.isSumOk).toBe(false);
    expect(plan.weightsPct["台股"]).toBeCloseTo(50, 5);
    expect(plan.weightsPct["美股"]).toBeCloseTo(50, 5);
    expect(plan.weightsPct["現金"]).toBeCloseTo(0, 5);
    const totalDelta = plan.catDelta["台股"] + plan.catDelta["美股"] + plan.catDelta["現金"];
    expect(totalDelta).toBeCloseTo(0, 4);
    expect(plan.categories["現金"].deltaTwd).toBeCloseTo(-model.cashTotal, 1);
  });

  it("computes leverage adjustment swap plan across balanced, increase, and decrease targets", () => {
    const balanced = computeLeveragePlan(model, model.effLeverage, "2026-06-15");
    expect(balanced.isBalanced).toBe(true);

    const increased = computeLeveragePlan(model, 1.1, "2026-06-15");
    expect(increased.isBalanced).toBe(false);
    expect(increased.isIncrease).toBe(true);
    expect(increased.absSwapTwd).toBeCloseTo(1.1 * model.totalAssets - model.totalExposure, 2);
    expect(increased.tw1Sym).toBe("TPE:0050");
    expect(increased.tw2Sym).toBe("TPE:00685L");

    const decreased = computeLeveragePlan(model, 0.5, "2026-06-15");
    expect(decreased.isIncrease).toBe(false);
    expect(decreased.minStockLev).toBeCloseTo((model.twTotal + model.usTotal) / model.totalAssets, 5);

    // Target leverage 0 (all-cash target) must NOT be treated as falsy and overwritten!
    const zeroLev = computeLeveragePlan(model, 0, "2026-06-15");
    expect(zeroLev.targetLev).toBe(0);
    expect(zeroLev.targetExposureTwd).toBe(0);
    expect(zeroLev.deltaExposureTwd).toBeCloseTo(-model.totalExposure, 2);
  });

  it("caps rebalance sell orders at holding market value and warns when RSU locks prevent full sell", () => {
    const rsuHeavyModel = {
      ...model,
      totalAssets: 1_000_000,
      twTotal: 100_000,
      usTotal: 800_000,
      cashTotal: 100_000,
      holdings: [
        {
          ...model.holdings[0],
          name: "台幣活存",
          ticker: null,
          category: "現金" as const,
          isRsu: false,
          valueTwd: 100_000
        },
        {
          ...model.holdings.find((h) => h.category === "台股")!,
          name: "0050",
          ticker: "TPE:0050",
          category: "台股" as const,
          isRsu: false,
          valueTwd: 100_000
        },
        {
          ...model.holdings.find((h) => h.ticker === "VT")!,
          name: "VT",
          ticker: "VT",
          category: "美股" as const,
          isRsu: false,
          valueTwd: 200_000
        },
        {
          ...model.holdings.find((h) => h.isRsu)!,
          name: "ACME RSU",
          ticker: "ACME",
          category: "美股" as const,
          isRsu: true,
          valueTwd: 600_000
        }
      ]
    };

    // Target US 20% (=200k) requires selling 600k of US, but non-RSU VT only has 200k
    const plan = computeRebalancePlan(
      rsuHeavyModel,
      { twPct: 60, usPct: 20, cashPct: 20, targetLev: 1.0, mode: "rebalance", newCashTwd: 0 },
      "2026-06-15"
    );

    const vtOrder = plan.orderRows.find((r) => r.ticker === "VT");
    expect(vtOrder).toBeDefined();
    expect(vtOrder!.deltaTwd).toBeCloseTo(-200_000, 2);
    expect(vtOrder!.afterValTwd).toBe(0);
    // No order row may ever recommend selling more than its current value
    for (const row of plan.orderRows) {
      expect(row.deltaTwd).toBeGreaterThanOrEqual(-row.curValTwd - 1e-6);
    }
    expect(plan.unallocatedSellByCategory["美股"]).toBeCloseTo(400_000, 2);
    expect(plan.warnings.length).toBeGreaterThan(0);
    expect(plan.warnings[0]).toContain("RSU");
    expect(plan.warnings[0]).toContain("NT$200,000");
    expect(plan.warnings[0]).toContain("NT$400,000");

    // Privacy Mode (hideAmounts: true) must mask all warning amounts and leak zero raw digits
    const privatePlan = computeRebalancePlan(
      rsuHeavyModel,
      { twPct: 60, usPct: 20, cashPct: 20, targetLev: 1.0, mode: "rebalance", newCashTwd: 0 },
      "2026-06-15",
      { hideAmounts: true }
    );
    expect(privatePlan.unallocatedSellByCategory["美股"]).toBeCloseTo(400_000, 2);
    expect(privatePlan.warnings.length).toBeGreaterThan(0);
    for (const w of privatePlan.warnings) {
      expect(w).toContain("NT$ ****");
      expect(w).not.toMatch(/NT\$\s*\d/);
      expect(w).not.toContain("200,000");
      expect(w).not.toContain("400,000");
    }

    // Also verify Privacy Mode when a category has ZERO non-RSU candidates (100% RSU locked)
    const rsuOnlyUsModel = {
      ...rsuHeavyModel,
      holdings: rsuHeavyModel.holdings.filter((h) => h.ticker !== "VT").map((h) =>
        h.isRsu ? { ...h, valueTwd: 800_000 } : h
      )
    };
    const privateRsuOnlyPlan = computeRebalancePlan(
      rsuOnlyUsModel,
      { twPct: 60, usPct: 20, cashPct: 20, targetLev: 1.0, mode: "rebalance", newCashTwd: 0 },
      "2026-06-15",
      { hideAmounts: true }
    );
    expect(privateRsuOnlyPlan.warnings.length).toBeGreaterThan(0);
    for (const w of privateRsuOnlyPlan.warnings) {
      expect(w).toContain("RSU");
      expect(w).toContain("NT$ ****");
      expect(w).not.toMatch(/NT\$\s*\d/);
      expect(w).not.toContain("800,000");
      expect(w).not.toContain("600,000");
    }
  });
});
