import { describe, expect, it } from "vitest";
import { computeModel } from "../src/core/model";
import { buildDemoDashboardPayload } from "../src/services/demo";

describe("computeModel", () => {
  const fixedNow = new Date(2026, 5, 15);

  it("builds complete valuation, leverage, RSU, and pending DCA state from demo sheets", () => {
    const demo = buildDemoDashboardPayload(fixedNow);
    const model = computeModel(demo.sheets, demo.overviewFormulas, {
      customCosts: {},
      includeUnvestedRsu: false,
      today: fixedNow
    });

    expect(model.usdTwd).toBeCloseTo(32.5, 2);
    expect(model.cashTotal).toBe(485000);
    expect(model.twTotal).toBe(622600);
    expect(model.usTotal).toBe(489580);
    expect(model.totalAssets).toBe(1597180);
    expect(model.effLeverage).toBeCloseTo((622600 + 489580) / 1597180, 5);

    expect(model.pendingDcaRows).toHaveLength(1);
    expect(model.pendingDcaRows[0]).toMatchObject({
      sym: "TPE:0050",
      amount: 12000
    });

    const holding0050 = model.tickerMap["TPE:0050"];
    expect(holding0050).toBeDefined();
    expect(holding0050.initQtyResolved).toBe(3000);
    expect(holding0050.initAvgCostResolved).toBe(48);
    expect(holding0050.loggedBuyQty).toBe(2200);
    // Moving average across init (3000*48=144000) + 55000 + 69600 = 268600 / 5200
    expect(holding0050.avgCostNative).toBeCloseTo(268600 / 5200, 4);
    expect(holding0050.costTwd).toBeCloseTo(268600, 1);

    expect(model.rsuTicker).toBe("ACME");
    expect(model.vestedRsu).toBe(12);
    expect(model.unvestedRsu).toBe(12);
    expect(model.nextVest?.shares).toBe(6);
  });

  it("includes unvested RSU as a simulated holding when toggled on", () => {
    const demo = buildDemoDashboardPayload(fixedNow);
    const base = computeModel(demo.sheets, demo.overviewFormulas, {
      includeUnvestedRsu: false,
      today: fixedNow
    });
    const withUnvested = computeModel(demo.sheets, demo.overviewFormulas, {
      includeUnvestedRsu: true,
      today: fixedNow
    });

    const unvestedRow = withUnvested.holdings.find((h) => h.key === "GOOG_UNVESTED");
    expect(unvestedRow).toBeDefined();
    expect(unvestedRow?.qty).toBe(12);
    expect(unvestedRow?.valueTwd).toBe(Math.round(12 * 175 * 32.5));
    expect(withUnvested.usTotal).toBe(base.usTotal + (unvestedRow?.valueTwd || 0));
    expect(withUnvested.cashTotal).toBe(base.cashTotal);
  });

  it("applies pre-split multipliers for TPE:0050 / TPE:00685L and skips #N/A history rows", () => {
    const demo = buildDemoDashboardPayload(fixedNow);
    const sheets = JSON.parse(JSON.stringify(demo.sheets));
    sheets["台股交易明細"].push([
      "2024/01/10",
      "買入",
      "一次買入",
      "TPE:0050",
      "150000",
      "150",
      "1000",
      "1",
      "拆股前"
    ]);
    sheets["台股交易明細"].push([
      "2024/02/10",
      "買入",
      "一次買入",
      "TPE:00685L",
      "60000",
      "60",
      "1000",
      "1",
      "正2拆股前"
    ]);
    sheets["歷史紀錄"].push(["2026/6/14", "#N/A", "480000", "#N/A"]);

    const model = computeModel(sheets, demo.overviewFormulas, { today: fixedNow });

    const preSplit0050 = model.allTradeLogs.find((l) => l.note === "拆股前");
    const preSplit685L = model.allTradeLogs.find((l) => l.note === "正2拆股前");
    expect(preSplit0050?.splitMult).toBe(4);
    expect(preSplit0050?.adjQty).toBe(4000);
    expect(preSplit685L?.splitMult).toBe(24);
    expect(preSplit685L?.adjQty).toBe(24000);
    expect(model.skippedNaCount).toBe(1);
  });

  it("does not misapply split multipliers to post-split high-price 0050 / 00685L trades", () => {
    const demo = buildDemoDashboardPayload(fixedNow);
    const sheets = JSON.parse(JSON.stringify(demo.sheets));
    sheets["台股交易明細"].push([
      "2027/01/10",
      "買入",
      "一次買入",
      "TPE:0050",
      "160000",
      "160",
      "1000",
      "1",
      "未來高價0050"
    ]);
    sheets["台股交易明細"].push([
      "2027/01/12",
      "買入",
      "一次買入",
      "TPE:00685L",
      "60000",
      "60",
      "1000",
      "1",
      "未來高價00685L"
    ]);

    const model = computeModel(sheets, demo.overviewFormulas, { today: new Date(2027, 1, 1) });
    const future0050 = model.allTradeLogs.find((l) => l.note === "未來高價0050");
    const future685L = model.allTradeLogs.find((l) => l.note === "未來高價00685L");
    expect(future0050?.splitMult).toBe(1);
    expect(future0050?.adjQty).toBe(1000);
    expect(future685L?.splitMult).toBe(1);
    expect(future685L?.adjQty).toBe(1000);
  });

  it("uses chronological moving-average replay for US realized P&L, closed TW stocks, and USD costNote", () => {
    const sheets = {
      整體財務狀況: [
        ["資產項目", "持有股數", "目前股價", "台幣現值", "佔比", "備註", "期初未記錄股數", "期初成本均價"],
        ["VOO", "10", "USD $210.00", "NT$68,250", "50%", "以當日VOO股價及匯率計", "", ""],
        ["QQQ", "20", "USD $500.00", "NT$325,000", "50%", "以當日QQQ股價及匯率計", "", ""]
      ],
      台股交易明細: [
        ["日期", "買賣別", "交易性質", "股票代碼", "金額", "成交股價", "股數", "手續費", "備註"],
        ["2025/08/01", "買入", "一次買入", "TPE:2317", "10000", "100", "100", "1", ""],
        ["2025/09/01", "賣出", "一次賣出", "TPE:2317", "12000", "120", "100", "1", ""],
        ["2025/10/01", "買入", "一次買入", "TPE:2317", "20000", "200", "100", "1", ""],
        ["2025/11/01", "賣出", "一次賣出", "TPE:2317", "21000", "210", "100", "1", ""]
      ],
      美股交易明細: [
        ["日期", "買賣別", "交易性質", "股票代碼", "金額(USD)", "成交股價(USD)", "股數", "備註", "匯率"],
        // Buy 10 @ 100 -> Sell 10 @ 120 (+$200) -> Later Buy 10 @ 200 (must NOT taint earlier sell!)
        ["2025/08/01", "買入", "一次買入", "VOO", "1000", "100", "10", "", "32.5"],
        ["2025/09/01", "賣出", "一次賣出", "VOO", "1200", "120", "10", "", "32.5"],
        ["2025/10/01", "買入", "一次買入", "VOO", "2000", "200", "10", "", "32.5"],
        // QQQ has 20 in overview but only 5 logged -> 15 initial unrecorded shares needing init cost
        ["2025/10/01", "買入", "一次買入", "QQQ", "2250", "450", "5", "", "32.5"]
      ],
      歷史紀錄: [["日期", "台股資產", "美股資產", "總資產"]]
    };
    const ovFormulas = [
      ["資產項目", "持有股數", "目前股價", "台幣現值", "佔比", "備註", "期初未記錄股數", "期初成本均價"],
      ["VOO", 10, '=GOOGLEFINANCE("VOO","price")', '=ROUND(B2*C2*GOOGLEFINANCE("CURRENCY:USDTWD"))', "", "", "", ""],
      ["QQQ", 20, '=GOOGLEFINANCE("QQQ","price")', '=ROUND(B3*C3*GOOGLEFINANCE("CURRENCY:USDTWD"))', "", "", "", ""]
    ];

    const model = computeModel(sheets, ovFormulas, { today: fixedNow });

    const vooRealized = model.realizedRows.find((r) => r.sym === "VOO");
    expect(vooRealized).toBeDefined();
    expect(vooRealized?.pnlUsd).toBeCloseTo(200, 4);
    expect(vooRealized?.avgBuyStr).toBe("USD $100.00");
    expect(vooRealized?.roiPct).toBeCloseTo(20, 4);

    // Closed TW stock TPE:2317 (not in overview tickerMap): +2000 + 1000 = +3000 on 30000 cost = +10%
    const twClosed = model.realizedRows.find((r) => r.sym === "TPE:2317");
    expect(twClosed).toBeDefined();
    expect(twClosed?.pnlTwd).toBeCloseTo(3000, 4);
    expect(twClosed?.roiPct).toBeCloseTo(10, 4);

    // US holding missing initial cost shows USD $ instead of NT$
    const qqqHolding = model.tickerMap["QQQ"];
    expect(qqqHolding?.needsInitCost).toBe(true);
    expect(qqqHolding?.costNote).toContain("USD $450.00");
    expect(qqqHolding?.costNote).not.toContain("NT$");
  });
});
