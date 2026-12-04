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
  /** SEC answered 404 for the issuer's companyfacts (closed-end funds and the like): nothing to wait for. */
  | "no_sec_facts"
  /** IFRS or non-USD reporter: no us-gaap EPS or equity to compute from, and no currency conversion. */
  | "foreign_filer_unsupported"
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

/** Price-like values (close, averages, range ends, book value per share): up to 4 decimals, no trailing zeros. */
export const fmt4 = (d: Dec): string => d.toDecimalPlaces(4).toFixed();

/** Ratios and percentages (P/E, P/B, % vs average, position in range) leave here with exactly 4 decimals: "12.0000", never "12". */
export const fmtRatio4 = (d: Dec): string => d.toFixed(4);

const DAY_MS = 86_400_000;

/** Whole days from `a` to `b` (both `YYYY-MM-DD`); negative when `b` is earlier. */
export function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / DAY_MS);
}
