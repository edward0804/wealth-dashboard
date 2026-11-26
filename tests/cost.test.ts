import { describe, expect, it } from "vitest";
import { compareTradesChronologically, replayMovingAverageCost } from "../src/core/cost";

describe("replayMovingAverageCost", () => {
  it("tracks moving average cost across initial holdings, buys, and partial sells", () => {
    const res = replayMovingAverageCost(
      [
        {
          dateSort: 20260110,
          side: "買入",
          sheetRow: 2,
          adjQty: 100,
          costNative: 15000,
          proceedsNative: 0
        },
        {
          dateSort: 20260201,
          side: "賣出",
          sheetRow: 3,
          adjQty: 100,
          costNative: 0,
          proceedsNative: 16000
        }
      ],
      100,
      100
    );

    // 100@100 + 100@150 => avg 125; sell 100@160 => realized +3500, remaining 100@125
    expect(res.finalQty).toBe(100);
    expect(res.finalAvgNative).toBeCloseTo(125, 6);
    expect(res.finalCostNative).toBeCloseTo(12500, 6);
    expect(res.realizedPnlNative).toBeCloseTo(3500, 6);
    expect(res.costSoldNative).toBeCloseTo(12500, 6);
  });

  it("sorts buys before sells on the same day and preserves zero-qty floor", () => {
    const res = replayMovingAverageCost(
      [
        {
          dateSort: 20260101,
          side: "賣出",
          sheetRow: 5,
          adjQty: 10,
          costNative: 0,
          proceedsNative: 200
        },
        {
          dateSort: 20260101,
          side: "買入",
          sheetRow: 2,
          adjQty: 10,
          costNative: 120,
          proceedsNative: 0
        }
      ],
      0,
      0
    );
    expect(res.finalQty).toBe(0);
    expect(res.realizedPnlNative).toBeCloseTo(80, 6);
  });

  it("satisfies strict weak ordering (antisymmetry + sheetRow tie-break) for same-day buys", () => {
    const a = { dateSort: 20260101, side: "買入", sheetRow: 2 };
    const b = { dateSort: 20260101, side: "買入", sheetRow: 5 };
    const s = { dateSort: 20260101, side: "賣出", sheetRow: 1 };

    expect(compareTradesChronologically(a, b)).toBeLessThan(0);
    expect(compareTradesChronologically(b, a)).toBeGreaterThan(0);
    expect(compareTradesChronologically(a, a)).toBe(0);
    expect(compareTradesChronologically(a, s)).toBeLessThan(0);
    expect(compareTradesChronologically(s, a)).toBeGreaterThan(0);
  });

  it("clamps oversells to available quantity without fabricating cost or 100% profit", () => {
    // Selling 10 shares when holding 0 must NOT report 100% profit
    const zeroHold = replayMovingAverageCost(
      [
        {
          dateSort: 20260105,
          side: "賣出",
          sheetRow: 2,
          adjQty: 10,
          costNative: 0,
          proceedsNative: 1500
        }
      ],
      0,
      0
    );
    expect(zeroHold.finalQty).toBe(0);
    expect(zeroHold.costSoldNative).toBe(0);
    expect(zeroHold.realizedPnlNative).toBe(0);
    expect(zeroHold.matchedSellQty).toBe(0);
    expect(zeroHold.unmatchedSellQty).toBe(10);

    // Holding 4 shares @ $100, selling 10 shares for $1500 ($150/sh): only 4 matched shares realize +$200
    const partialOversell = replayMovingAverageCost(
      [
        {
          dateSort: 20260101,
          side: "買入",
          sheetRow: 2,
          adjQty: 4,
          costNative: 400,
          proceedsNative: 0
        },
        {
          dateSort: 20260110,
          side: "賣出",
          sheetRow: 3,
          adjQty: 10,
          costNative: 0,
          proceedsNative: 1500
        }
      ],
      0,
      0
    );
    expect(partialOversell.finalQty).toBe(0);
    expect(partialOversell.matchedSellQty).toBe(4);
    expect(partialOversell.unmatchedSellQty).toBe(6);
    expect(partialOversell.costSoldNative).toBeCloseTo(400, 6);
    expect(partialOversell.realizedPnlNative).toBeCloseTo(200, 6);
  });
});
