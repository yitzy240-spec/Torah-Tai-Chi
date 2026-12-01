// Next-free helpers for the upcoming-holiday card (kept out of
// hebcal-slug.ts, which is mirrored byte-for-byte into the website).

/**
 * Hebcal attaches a clock time to candle-lighting style holidays, e.g.
 * "Chanukah: 1 Candle" -> "2026-12-04T16:10:00-05:00". Keep only the
 * YYYY-MM-DD part so date math ("in N days") never produces NaN.
 */
export function isoDay(hebcalDate: string): string {
  return hebcalDate.slice(0, 10);
}

/**
 * Display name for an upcoming-holiday card: drops Hebcal's "Erev " prefix
 * and the per-night ": N Candle(s)" suffix on Chanukah.
 */
export function holidayDisplayName(hebcalTitle: string): string {
  return hebcalTitle
    .replace(/^Erev\s+/, "")
    .replace(/:\s*\d+\s+Candles?$/i, "")
    .trim();
}
