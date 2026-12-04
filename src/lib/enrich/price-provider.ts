export interface PriceBar {
  /** `YYYY-MM-DD`, a trading day. */
  date: string;
  /** Split-adjusted close as a decimal string. */
  closeAdj: string;
}

/** Closes must be split-adjusted, or the 200-day average is wrong after a split. */
export interface PriceProvider {
  name: string;
  /** Daily closes for `from`..`to` inclusive, ascending. Throws PriceProviderError. */
  dailyCloses(ticker: string, from: string, to: string): Promise<PriceBar[]>;
}

export type PriceErrorKind = "not_found" | "rate_limited" | "bad_response" | "unavailable";

export class PriceProviderError extends Error {
  kind: PriceErrorKind;

  constructor(kind: PriceErrorKind, message: string) {
    super(message);
    this.kind = kind;
  }
}
