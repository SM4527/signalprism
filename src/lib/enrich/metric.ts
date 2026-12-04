import Decimal from "decimal.js";

/** Why a value is null. "Not meaningful" reasons render as "n/m"; the rest as a dash with the reason on hover. */
export type NullReason =
  | "no_eps_facts"
  | "insufficient_quarters"
  | "fundamentals_stale"
  | "eps_not_meaningful"
  | "no_equity"
  | "equity_not_meaningful"
  | "no_shares_outstanding"
  | "shares_outstanding_stale"
  | "no_price"
  | "insufficient_history"
  | "flat_range"
  /** Signals filed more than 7 days before enrichment get no price half (first-run history). */
  | "backfill_no_price"
  | "price_unconfigured"
  | "price_unavailable"
  | "no_ticker"
  | "no_facts"
  | "facts_unavailable"
  /** The data was still being fetched when the signal was enriched. */
  | "timeout";

/** A decimal string, or null with the reason; `reason` is set exactly when `value` is null. */
export interface Metric {
  value: string | null;
  reason: NullReason | null;
}

export const ok = (value: string): Metric => ({ value, reason: null });
export const missing = (reason: NullReason): Metric => ({ value: null, reason });

/** Own Decimal constructor: high precision, half-up, so no other code's global settings leak in. */
export const D = Decimal.clone({ precision: 40, rounding: Decimal.ROUND_HALF_UP });
export type Dec = InstanceType<typeof D>;

/** Ratios, percentages and averages leave here as 4-decimal strings without trailing zeros. */
export const fmt4 = (d: Dec): string => d.toDecimalPlaces(4).toFixed();

const DAY_MS = 86_400_000;

/** Whole days from `a` to `b` (both `YYYY-MM-DD`); negative when `b` is earlier. */
export function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / DAY_MS);
}
