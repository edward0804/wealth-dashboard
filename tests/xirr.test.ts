import { describe, expect, it } from "vitest";
import { solveXirrPct } from "../src/core/xirr";

describe("solveXirrPct", () => {
  it("computes an exact 10% annualized return over 365 days", () => {
    const xirr = solveXirrPct([
      { iso: "2025-01-01", amount: -1000 },
      { iso: "2026-01-01", amount: 1100 }
    ]);
    expect(xirr).not.toBeNull();
    expect(xirr as number).toBeCloseTo(10, 3);
  });

  it("aggregates multiple cashflows on the same calendar day", () => {
    const xirr = solveXirrPct([
      { iso: "2025-01-01", amount: -600 },
      { iso: "2025-01-01", amount: -400 },
      { iso: "2026-01-01", amount: 1200 }
    ]);
    expect(xirr).not.toBeNull();
    expect(xirr as number).toBeCloseTo(20, 3);
  });

  it("returns null when cashflows lack two signs or span less than 1 day", () => {
    expect(solveXirrPct([{ iso: "2025-01-01", amount: -1000 }])).toBeNull();
    expect(
      solveXirrPct([
        { iso: "2025-01-01", amount: -1000 },
        { iso: "2025-01-01", amount: 1005 }
      ])
    ).toBeNull();
  });

  it("solves multi-sign-change non-monotonic cashflows via multi-bracket scanning", () => {
    // -1000 at t=0, +2300 at t=1yr, -1320 at t=2yr has exact roots at r=10% and r=20%
    // Endpoints (-0.95 and +15.0) both yield negative NPV, which previously broke single-bracket bisection
    const xirr = solveXirrPct([
      { iso: "2024-01-01", amount: -1000 },
      { iso: "2025-01-01", amount: 2300 },
      { iso: "2026-01-01", amount: -1320 }
    ]);
    expect(xirr).not.toBeNull();
    // Should prefer root closest to 0% (~10%)
    expect(xirr as number).toBeCloseTo(10, 0);
  });

  it("solves long-horizon cashflows without overflow at extreme negative rates", () => {
    // 40-year investment doubling every ~10 years (~7.18% annualized)
    const xirr = solveXirrPct([
      { iso: "1986-01-01", amount: -1000 },
      { iso: "2026-01-01", amount: 16000 }
    ]);
    expect(xirr).not.toBeNull();
    expect(xirr as number).toBeCloseTo(7.177, 1);
  });
});
