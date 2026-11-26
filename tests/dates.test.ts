import { describe, expect, it } from "vitest";
import { parseBenchDateIso, parseDateLoose, toIsoDateStr, todayIsoStr } from "../src/utils/dates";

describe("date helpers", () => {
  it("parses slash and hyphen dates strictly in UTC, strips time suffixes, and rejects invalid dates", () => {
    const d = parseDateLoose("2026/03/09");
    expect(d).not.toBeNull();
    expect(toIsoDateStr(d)).toBe("2026-03-09");

    // Time suffixes must be stripped cleanly without producing NaN
    const dWithTime = parseDateLoose("2026/03/09 16:00:00");
    expect(dWithTime).not.toBeNull();
    expect(toIsoDateStr(dWithTime)).toBe("2026-03-09");

    // Overflowing calendar dates must be rejected
    expect(parseDateLoose("2026-02-31")).toBeNull();
    expect(parseDateLoose("2026-02-29")).toBeNull();
    expect(toIsoDateStr(parseDateLoose("2024-02-29"))).toBe("2024-02-29");
    expect(parseDateLoose("bad")).toBeNull();
    expect(todayIsoStr(new Date(2026, 10, 5))).toBe("2026-11-05");
  });

  it("normalizes ISO, M/D/YYYY (Google Sheets en_US), and unambiguous DD/MM/YYYY benchmark dates", () => {
    expect(parseBenchDateIso("2026/1/5 16:00:00")).toBe("2026-01-05");
    expect(parseBenchDateIso("11/25/2026")).toBe("2026-11-25");
    expect(parseBenchDateIso("05/11/2026")).toBe("2026-05-11");
    expect(parseBenchDateIso("25/11/2026")).toBe("2026-11-25");
    expect(parseBenchDateIso("31/02/2026")).toBe("");
    expect(parseBenchDateIso("")).toBe("");
  });
});
