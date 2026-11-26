import { describe, expect, it } from "vitest";
import {
  OVERVIEW_HEADER_SPECS,
  adaptSheetsToCanonical,
  colIdxToLetter,
  extractRowMeta,
  resolveHeaderMap
} from "../src/core/schema";

describe("Canonical Schema v2 adapter", () => {
  it("converts zero-based column indices to A1 letters", () => {
    expect(colIdxToLetter(0)).toBe("A");
    expect(colIdxToLetter(25)).toBe("Z");
    expect(colIdxToLetter(26)).toBe("AA");
  });

  it("maps reordered English headers without confusing Initial Shares for Shares", () => {
    const map = resolveHeaderMap(
      ["Market Value", "Initial Shares", "Shares", "Asset", "Price", "Initial Cost"],
      OVERVIEW_HEADER_SPECS
    );
    expect(map.valueTwd).toBe(0);
    expect(map.initQty).toBe(1);
    expect(map.qty).toBe(2);
    expect(map.name).toBe(3);
    expect(map.unitPrice).toBe(4);
    expect(map.initCost).toBe(5);
  });

  it("adapts custom reordered sheets and extracts tickers from GOOGLEFINANCE formulas", () => {
    const canonical = adaptSheetsToCanonical(
      {
        Overview: [
          ["Asset", "Shares", "Price", "Market Value", "Memo", "Initial Shares", "Initial Cost"],
          ["台積電", "100", "1,000", "100,000", "core", "50", "600"]
        ],
        "TW Trades": [
          ["Date", "Side", "Type", "Symbol", "Amount", "Price", "Shares"],
          ["2026/02/01", "BUY", "一次買入", "TPE:2330", "10000", "1000", "10"]
        ]
      },
      [
        ["Asset", "Shares", "Price", "Market Value"],
        ["台積電", '=SUMIFS("TPE:2330")', '=GOOGLEFINANCE("TPE:2330","price")', "=B2*C2"]
      ]
    );

    expect(canonical.canonicalVersion).toBe(2);
    expect(canonical.overviewSheetName).toBe("Overview");
    expect(canonical.twTrades[0].side).toBe("買入");
    expect(canonical.overviewRowsRaw[0].rawInitQty).toBe("50");

    const meta = extractRowMeta(
      canonical.overviewRowsRaw[0].dispRow,
      canonical.overviewRowsRaw[0].formRow,
      canonical.ovMap
    );
    expect(meta.ticker).toBe("TPE:2330");
    expect(meta.category).toBe("台股");
    expect(meta.currency).toBe("TWD");
  });

  it("prevents Pass 3 fallbacks from colliding with already-assigned columns", () => {
    // Missing Weight (fallback 4) and Note (fallback 5), while col 4 = Price and col 5 = Initial Cost
    const map = resolveHeaderMap(
      ["Market Value", "Initial Shares", "Shares", "Asset", "Price", "Initial Cost"],
      OVERVIEW_HEADER_SPECS
    );
    expect(map.unitPrice).toBe(4);
    expect(map.initCost).toBe(5);
    expect(map.weightPct).toBe(-1);
    expect(map.note).toBe(-1);
  });

  it("does not misclassify common non-ticker words in notes or arbitrary col 8 values as FX", () => {
    const cm = { name: 0, qty: 1, unitPrice: 2, valueTwd: 3, note: 5 };
    for (const word of ["USD", "TWD", "JPY", "ETF", "DEMO", "BANK", "ATM", "RSU", "DCA", "XIRR", "NAV", "APP"]) {
      const meta = extractRowMeta(
        ["現金或說明", "1", "100", "100", "", `這是 ${word} 帳戶備註`],
        ["現金或說明", "", "", "", "", ""],
        cm
      );
      expect(meta.ticker).toBeNull();
    }

    // Still picks a real ticker after skipping non-ticker words
    const metaWithRealTicker = extractRowMeta(
      ["全球股", "10", "USD $120", "39000", "", "以當日 USD 計價之 VT ETF 股價"],
      ["全球股", "", "", "", "", ""],
      cm
    );
    expect(metaWithRealTicker.ticker).toBe("VT");

    // Reordered US Trades where col 8 holds Shares (25 -> inside 10..100!) must NOT become fxHintFromUs
    const canonical = adaptSheetsToCanonical({
      "US Trades": [
        ["Date", "Side", "Type", "Symbol", "Amount", "Price", "Note", "Extra", "Shares"],
        ["2026/02/01", "BUY", "一次買入", "VT", "2500", "100", "memo", "", "25"]
      ]
    });
    expect(canonical.fxHintFromUs).toBe(0);
    expect(canonical.usTrades[0].qty).toBe(25);
  });
});
