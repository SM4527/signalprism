export type ReturnStatus = "pending" | "ok" | "unavailable";

/** Fixed strings, explained in plain words by the UI and prism-mcp. */
export type ReturnReason = "no_price_ticker" | "not_found" | "out_of_range" | "no_bars_after" | "missing_bar";

/** One horizon of one signal. Fields are null while unknown; decimals are strings (closes 6 dp, returns 4 dp). */
export interface HorizonResult {
  days: number;
  status: ReturnStatus;
  reason: ReturnReason | null;
  baseDate: string | null;
  targetDate: string | null;
  priceDate: string | null;
  baseClose: string | null;
  close: string | null;
  benchBaseClose: string | null;
  benchClose: string | null;
  retPct: string | null;
  benchRetPct: string | null;
  excessPp: string | null;
}
