import Decimal from "decimal.js";
import type { EnrichmentRow } from "./store.ts";

/** Plain-language text for a null reason, as shown on the Valuation card and in tooltips. */
export const REASON_TEXT: Record<string, string> = {
  no_eps_facts: "no earnings-per-share data",
  insufficient_quarters: "fewer than four consecutive quarters of EPS",
  fundamentals_stale: "the latest filed quarter is more than 200 days old",
  eps_not_meaningful: "EPS is zero or negative",
  no_equity: "no stockholders' equity reported",
  equity_not_meaningful: "stockholders' equity is zero or negative",
  no_shares_outstanding: "no share count reported for the whole company",
  shares_outstanding_stale: "the reported share count is too far from the equity date",
  no_price: "no price",
  insufficient_history: "not enough price history",
  flat_range: "the 52-week high equals the low",
  backfill_no_price: "older signal: no price lookup",
  price_unconfigured: "no price provider configured",
  price_unavailable: "price data unavailable",
  no_ticker: "no ticker",
  no_facts: "no fundamentals data",
  facts_unavailable: "fundamentals data unavailable",
  no_sec_facts: "SEC has no financial data for this issuer (common for funds)",
  foreign_filer_unsupported: "reports under IFRS in a non-US currency; P/E and P/B not computed",
  timeout: "still being fetched",
};

/** Reasons that mean "not meaningful" rather than "missing": shown as n/m. */
export const NM_REASONS = new Set(["eps_not_meaningful", "equity_not_meaningful"]);

const fixed = (v: string, dp: number) => new Decimal(v).toDecimalPlaces(dp, Decimal.ROUND_HALF_UP).toFixed(dp);

/** `14.3`, `n/m` when not meaningful, `—` when missing. */
export function fmtRatio(value: string | null, reason: string | null | undefined): string {
  if (value !== null) return fixed(value, 1);
  return reason && NM_REASONS.has(reason) ? "n/m" : "—";
}

/** `+8.3%` / `-7.8%` (one decimal), or `—`. */
export function fmtSignedPct(value: string | null): string {
  if (value === null) return "—";
  const d = new Decimal(value);
  return `${d.gte(0) ? "+" : "-"}${fixed(d.abs().toString(), 1)}%`;
}

/** A decimal rounded half-up to `dp` places, or `—`. */
export const fmtFixed = (v: string | null, dp: number) => (v === null ? "—" : fixed(v, dp));

/** `31%` (whole percent), or `—`. */
export const fmtPct0 = (v: string | null) => (v === null ? "—" : `${fixed(v, 0)}%`);

export const fmtPrice = (v: string | null) => (v === null ? "—" : `$${fixed(v, 2)}`);

export function reasonOf(e: EnrichmentRow, field: string): string | null {
  return e.reasons.fields[field] ?? null;
}

/** Shown in place of the card for a plan purchase (10b5-1, ESPP, DRIP, 401(k)): such signals are never enriched. */
export const PLAN_PURCHASE_TEXT = "Plan purchase: valuation not computed";

export type CardNotice = { text: string };

/**
 * What to say when a half of the valuation is missing: `sample` (mock provider) gets the sample wording
 * ("No sample price data"), never bare dashes.
 */
export function halfNotices(e: EnrichmentRow, o: { sample: boolean; windowDays: number }): { price: string | null; fundamentals: string | null } {
  const { price, fundamentals } = e.reasons.halves;
  const priceText =
    price === "ok" ? null
    : price === "backfill_no_price" ? `No price lookup: filed more than ${o.windowDays} days before this snapshot.`
    : price === "no_ticker" ? "No ticker"
    : price === "timeout" ? "Price data is still being fetched."
    : price === "price_unconfigured" ? "No price provider is configured."
    : o.sample ? "No sample price data" : "Price data unavailable.";
  const factsText =
    fundamentals === "ok" ? null
    : fundamentals === "timeout" ? "Fundamentals are still being fetched."
    : fundamentals === "no_sec_facts" ? "SEC has no financial data for this issuer (common for funds)"
    : fundamentals === "foreign_filer_unsupported" ? "Reports under IFRS in a non-US currency; P/E and P/B not computed"
    : fundamentals === "no_facts" ? (o.sample ? "No sample fundamentals data" : "No fundamentals found for this company.")
    : "Fundamentals unavailable.";
  return { price: priceText, fundamentals: factsText };
}
