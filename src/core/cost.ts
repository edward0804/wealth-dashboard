import type { CostReplayTrade, MovingAverageResult } from "../types/sheets";

export interface ChronologicalTradeLike {
  dateSort: number;
  side: string;
  sheetRow: number;
}

/**
 * Strict weak ordering comparator: ascending by date, buys before sells on the same day,
 * then ascending by sheetRow for deterministic replay.
 */
export function compareTradesChronologically(
  a: ChronologicalTradeLike,
  b: ChronologicalTradeLike
): number {
  const sideRank = (s: string): number => (s === "買入" ? 0 : 1);
  return a.dateSort - b.dateSort || sideRank(a.side) - sideRank(b.side) || a.sheetRow - b.sheetRow;
}

// Chronological Moving-Average Cost Engine (combines pre-sheet initial shares + all logged trades)
export function replayMovingAverageCost(
  trades: CostReplayTrade[] | null | undefined,
  initQty: number,
  initAvgCost: number
): MovingAverageResult {
  const sorted = (trades || []).slice().sort(compareTradesChronologically);

  let q = Math.max(0, Number(initQty) || 0);
  let linA = q;
  let linB = 0;
  let costPool = q * Math.max(0, Number(initAvgCost) || 0);
  let realizedPnlNative = 0;
  let costSoldNative = 0;
  let matchedSellQty = 0;
  let unmatchedSellQty = 0;

  for (const t of sorted) {
    if (t.adjQty <= 0) continue;
    if (t.side === "買入") {
      q += t.adjQty;
      linB += t.costNative;
      costPool += t.costNative;
    } else if (t.side === "賣出") {
      const matchedQty = Math.min(q, t.adjQty);
      const oversell = Math.max(0, t.adjQty - matchedQty);
      matchedSellQty += matchedQty;
      unmatchedSellQty += oversell;

      if (matchedQty > 0 && q > 0) {
        const avgBefore = costPool / q;
        const matchedProceeds = t.proceedsNative * (matchedQty / t.adjQty);
        costSoldNative += avgBefore * matchedQty;
        realizedPnlNative += matchedProceeds - avgBefore * matchedQty;
        const nextQ = Math.max(0, q - matchedQty);
        const frac = nextQ / q;
        linA *= frac;
        linB *= frac;
        q = nextQ;
        costPool = avgBefore * q;
      }
    }
  }

  const finalAvgNative = q > 0 ? costPool / q : initAvgCost > 0 ? initAvgCost : 0;
  return {
    finalQty: q,
    finalCostNative: costPool,
    finalAvgNative,
    linA,
    linB,
    realizedPnlNative,
    costSoldNative,
    matchedSellQty,
    unmatchedSellQty
  };
}
