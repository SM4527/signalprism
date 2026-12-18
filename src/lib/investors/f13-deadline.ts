import { FEDERAL_HOLIDAYS } from "../sec/federal-holidays.ts";
import { addDays } from "../signals/dates.ts";

/**
 * 13F filing deadline (plan 7): 45 days after the quarter end, moved to the next business day past weekends and U.S.
 * federal holidays. A filer is flagged missing from `flagFrom`: the deadline plus 3 business days, inclusive (Q4 2026:
 * deadline Tue 2027-02-16, flagged from Fri 2027-02-19). Dates are `YYYY-MM-DD` (Eastern days).
 */
export const F13_GRACE_BUSINESS_DAYS = 3;

export function isF13BusinessDay(iso: string): boolean {
  const dow = new Date(`${iso}T00:00:00Z`).getUTCDay();
  return dow !== 0 && dow !== 6 && !FEDERAL_HOLIDAYS.has(iso);
}

/** The business day on or after `iso`. */
export function rollForward(iso: string): string {
  let d = iso;
  while (!isF13BusinessDay(d)) d = addDays(d, 1);
  return d;
}

/** `n` business days after `iso` (which need not be one). */
export function addBusinessDays(iso: string, n: number): string {
  let d = iso;
  for (let left = n; left > 0; ) {
    d = addDays(d, 1);
    if (isF13BusinessDay(d)) left--;
  }
  return d;
}

export const deadlineFor = (period: string): string => rollForward(addDays(period, 45));
export const flagFrom = (period: string): string => addBusinessDays(deadlineFor(period), F13_GRACE_BUSINESS_DAYS);

/** The quarter end before / after a quarter end (`YYYY-03-31` ...), or null for any other date. */
const QUARTER_ENDS = ["03-31", "06-30", "09-30", "12-31"];

function quarterShift(period: string, by: 1 | -1): string | null {
  const m = /^(\d{4})-(\d{2}-\d{2})$/.exec(period);
  const q = m ? QUARTER_ENDS.indexOf(m[2]!) : -1;
  if (!m || q < 0) return null;
  let y = Number(m[1]);
  let i = q + by;
  if (i < 0) [i, y] = [3, y - 1];
  if (i > 3) [i, y] = [0, y + 1];
  return `${y}-${QUARTER_ENDS[i]}`;
}
export const previousQuarterEnd = (period: string) => quarterShift(period, -1);
export const nextQuarterEnd = (period: string) => quarterShift(period, 1);
