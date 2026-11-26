export function todayIsoStr(now: Date = new Date()): string {
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
}

/**
 * Strictly parses YYYY-M-D or YYYY/M/D (optionally followed by a time suffix)
 * into a UTC midnight Date, rejecting overflowing calendar dates (e.g. 2026-02-31).
 */
export function parseDateLoose(str: string | null | undefined): Date | null {
  if (!str) return null;
  const datePart = String(str).trim().split(/[T\s]/)[0];
  const m = datePart.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/);
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (!Number.isInteger(y) || !Number.isInteger(mo) || !Number.isInteger(d)) return null;
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (
    Number.isNaN(dt.getTime()) ||
    dt.getUTCFullYear() !== y ||
    dt.getUTCMonth() !== mo - 1 ||
    dt.getUTCDate() !== d
  ) {
    return null;
  }
  return dt;
}

export function toIsoDateStr(d: Date | null | undefined): string {
  if (!d || Number.isNaN(d.getTime())) return "";
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
}

/**
 * Normalizes benchmark timestamps in YYYY/M/D, YYYY-M-D, M/D/YYYY (Google Sheets en_US),
 * or unambiguous DD/MM/YYYY (first segment > 12) into ISO YYYY-MM-DD.
 */
export function parseBenchDateIso(raw: unknown): string {
  if (!raw) return "";
  const s = String(raw).trim().split(/[T\s]/)[0];
  const mIso = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/);
  if (mIso) {
    const dt = parseDateLoose(`${mIso[1]}-${mIso[2]}-${mIso[3]}`);
    return dt ? toIsoDateStr(dt) : "";
  }
  const mSlash = s.match(/^(\d{1,2})[-/](\d{1,2})[-/](\d{4})$/);
  if (mSlash) {
    const first = Number(mSlash[1]);
    const second = Number(mSlash[2]);
    const year = Number(mSlash[3]);
    const [month, day] = first > 12 ? [second, first] : [first, second];
    const dt = parseDateLoose(`${year}-${month}-${day}`);
    return dt ? toIsoDateStr(dt) : "";
  }
  return "";
}
