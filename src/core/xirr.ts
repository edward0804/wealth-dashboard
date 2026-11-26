import type { XirrCashflow } from "../types/sheets";
import { parseDateLoose } from "../utils/dates";

const XIRR_SCAN_GRID: readonly number[] = [
  -0.999, -0.995, -0.99, -0.95, -0.9, -0.8, -0.7, -0.6, -0.5, -0.4,
  -0.3, -0.2, -0.15, -0.1, -0.05, -0.02, 0,
  0.02, 0.05, 0.08, 0.1, 0.15, 0.2, 0.3, 0.4, 0.5, 0.75, 1.0,
  1.5, 2.0, 3.0, 5.0, 10.0, 15.0, 25.0, 50.0, 100.0
];

// Multi-bracket scanning + Bisection XIRR solver (returns annualized % or null)
export function solveXirrPct(rawCashflows: XirrCashflow[] | null | undefined): number | null {
  const byDay = new Map<string, number>();
  for (const cf of rawCashflows || []) {
    if (!cf || !cf.iso || !Number.isFinite(cf.amount) || Math.abs(cf.amount) < 1e-4) continue;
    byDay.set(cf.iso, (byDay.get(cf.iso) || 0) + cf.amount);
  }

  const cfs = Array.from(byDay.entries())
    .map(([iso, amount]) => ({ iso, amount, tMs: parseDateLoose(iso)?.getTime() || 0 }))
    .filter((x) => x.tMs > 0 && Math.abs(x.amount) > 1e-2)
    .sort((a, b) => a.tMs - b.tMs);

  if (cfs.length < 2) return null;
  const hasNeg = cfs.some((c) => c.amount < 0);
  const hasPos = cfs.some((c) => c.amount > 0);
  if (!hasNeg || !hasPos) return null;

  const t0 = cfs[0].tMs;
  const spanDays = (cfs[cfs.length - 1].tMs - t0) / 86400000;
  if (spanDays < 1) return null;

  const npv = (r: number): number => {
    let sum = 0;
    const base = 1 + r;
    if (base <= 0) return Infinity;
    for (const c of cfs) {
      const yrs = (c.tMs - t0) / (365 * 86400000);
      const term = c.amount / Math.pow(base, yrs);
      if (!Number.isFinite(term)) return term;
      sum += term;
      if (!Number.isFinite(sum)) return sum;
    }
    return sum;
  };

  // Multi-bracket scan across finite NPV samples (avoids long-horizon overflow and non-monotonic sign misses)
  const samples: Array<{ r: number; f: number }> = [];
  for (const r of XIRR_SCAN_GRID) {
    const f = npv(r);
    if (!Number.isFinite(f)) continue;
    if (Math.abs(f) < 1e-6) return r * 100;
    samples.push({ r, f });
  }

  const brackets: Array<{ lo: number; hi: number; fLo: number; fHi: number }> = [];
  for (let i = 0; i < samples.length - 1; i++) {
    const a = samples[i];
    const b = samples[i + 1];
    if ((a.f < 0 && b.f > 0) || (a.f > 0 && b.f < 0)) {
      brackets.push({ lo: a.r, hi: b.r, fLo: a.f, fHi: b.f });
    }
  }

  if (brackets.length === 0) return null;

  // Prefer the root bracket closest to 0% (standard financial convention for multi-root cashflows)
  brackets.sort((a, b) => Math.abs(0.5 * (a.lo + a.hi)) - Math.abs(0.5 * (b.lo + b.hi)));
  let { lo, hi, fLo } = brackets[0];

  for (let iter = 0; iter < 85; iter++) {
    const mid = 0.5 * (lo + hi);
    const fMid = npv(mid);
    if (!Number.isFinite(fMid)) return null;
    if (Math.abs(fMid) < 1e-5) return mid * 100;
    if (fLo * fMid <= 0) {
      hi = mid;
    } else {
      lo = mid;
      fLo = fMid;
    }
  }
  return 0.5 * (lo + hi) * 100;
}
