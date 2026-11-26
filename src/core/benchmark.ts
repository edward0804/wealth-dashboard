import type {
  BenchmarkLookup,
  BenchmarkTickerInfo,
  BenchmarkTradeAnchor,
  SheetRow,
  SheetsRecord
} from "../types/sheets";
import { parseBenchDateIso, todayIsoStr } from "../utils/dates";
import { parseNum } from "../utils/formatters";
import { resolveSheetEntry } from "./schema";

interface BenchPoint {
  iso: string;
  px: number;
}

function sortAndDedupeSeries(pts: BenchPoint[]): BenchPoint[] {
  const byIso = new Map<string, number>();
  for (const p of pts) {
    if (p.iso && p.px > 0) {
      byIso.set(p.iso, p.px);
    }
  }
  return Array.from(byIso.entries())
    .sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0))
    .map(([iso, px]) => ({ iso, px }));
}

export function parseBenchmarkSeries(
  sheetsOrRows: SheetsRecord | SheetRow[] | null | undefined,
  usdTwd: number,
  allTradeLogs: BenchmarkTradeAnchor[] | null | undefined,
  tickerMap: Record<string, BenchmarkTickerInfo> | null | undefined
): BenchmarkLookup {
  const benchRows = Array.isArray(sheetsOrRows)
    ? sheetsOrRows
    : resolveSheetEntry(sheetsOrRows || {}, "benchmark").rows || [];

  const colPairs: ReadonlyArray<[string, number, number]> = [
    ["TPE:0050", 0, 1],
    ["VT", 2, 3],
    ["VOO", 4, 5],
    ["QQQ", 6, 7],
    ["USDTWD", 8, 9]
  ];
  const seriesMap: Record<string, BenchPoint[]> = {
    "TPE:0050": [],
    VT: [],
    VOO: [],
    QQQ: [],
    USDTWD: []
  };

  for (let rIdx = 2; rIdx < benchRows.length; rIdx++) {
    const row = benchRows[rIdx];
    if (!row) continue;
    for (const [key, dc, pc] of colPairs) {
      const iso = parseBenchDateIso(row[dc]);
      const px = parseNum(row[pc]);
      if (iso && px > 0) seriesMap[key].push({ iso, px });
    }
  }

  // Record which symbols had empty benchmark cache BEFORE inserting trade-log fallbacks
  const emptyAtStart = new Set<string>(
    Object.keys(seriesMap).filter((k) => seriesMap[k].length === 0)
  );
  const todayIso = todayIsoStr();
  const ascAnchors = (allTradeLogs || [])
    .filter((l) => Boolean(l && l.dateIso && l.pxNum > 0 && emptyAtStart.has(l.sym)))
    .slice()
    .sort((a, b) => ((a.dateIso || "") < (b.dateIso || "") ? -1 : (a.dateIso || "") > (b.dateIso || "") ? 1 : 0));

  for (const l of ascAnchors) {
    const adjPx = l.splitMult > 1 ? l.pxNum / l.splitMult : l.pxNum;
    seriesMap[l.sym].push({ iso: l.dateIso as string, px: adjPx });
  }
  for (const k of ["TPE:0050", "VT", "VOO", "QQQ"]) {
    if (tickerMap && tickerMap[k] && tickerMap[k].marketPrice > 0) {
      seriesMap[k].push({ iso: todayIso, px: tickerMap[k].marketPrice });
    }
    seriesMap[k] = sortAndDedupeSeries(seriesMap[k]);
  }
  if (usdTwd > 0) seriesMap["USDTWD"].push({ iso: todayIso, px: usdTwd });
  seriesMap["USDTWD"] = sortAndDedupeSeries(seriesMap["USDTWD"]);

  function lookupAtOrBefore(key: string, iso: string): number | null {
    const arr = seriesMap[key];
    if (!arr || arr.length === 0) return null;
    if (iso <= arr[0].iso) return arr[0].px;
    if (iso >= arr[arr.length - 1].iso) return arr[arr.length - 1].px;
    let lo = 0;
    let hi = arr.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (arr[mid].iso <= iso) lo = mid + 1;
      else hi = mid - 1;
    }
    return arr[Math.max(0, hi)].px;
  }

  function getFx(iso: string): number {
    return lookupAtOrBefore("USDTWD", iso) || usdTwd || 32.5;
  }

  function getTwdPrice(sym: string, iso: string): number | null {
    const raw = lookupAtOrBefore(sym, iso);
    if (!raw || raw <= 0) return null;
    return sym.startsWith("TPE:") ? raw : raw * getFx(iso);
  }

  return {
    hasCache: benchRows.length > 5,
    getFx,
    getTwdPrice
  };
}
