/** What a provider returns: the raw (unadjusted) close of a trading day and the split that took effect that day. */
export interface RawBar {
  /** `YYYY-MM-DD`, a trading day. */
  date: string;
  /** The close as traded, a decimal string. Dividends never matter, so no dividend-adjusted series is wanted. */
  close: string;
  /** Shares after per share before, on the ex-date: 2 for a 2-for-1 split, 0.1 for a 1-for-10 reverse split, else 1. */
  splitFactor: string;
}

/** A split-adjusted close, computed from the cached raw bars (see `getBars`). */
export interface PriceBar {
  /** `YYYY-MM-DD`, a trading day. */
  date: string;
  /** The close divided by the product of the split factors of all later bars, as a decimal string. */
  closeAdj: string;
}

export interface PriceProvider {
  name: string;
  /** Raw daily closes with split factors for `from`..`to` inclusive, ascending. Throws PriceProviderError. */
  dailyCloses(ticker: string, from: string, to: string): Promise<RawBar[]>;
  /** Throws `rate_limited` when a request must not be made now (a guard or cooldown). Called before every request. */
  preflight?(now: Date): void;
  /** True when the provider counts its own requests (retries included) in `price_call_hourly`. */
  countsOwnRequests?: boolean;
}

export type PriceErrorKind = "not_found" | "rate_limited" | "bad_response" | "unavailable";

export class PriceProviderError extends Error {
  kind: PriceErrorKind;

  constructor(kind: PriceErrorKind, message: string) {
    super(message);
    this.name = "PriceProviderError";
    this.kind = kind;
  }
}
