import { z } from "zod";
import { ROLES } from "../sec/roles.ts";

/**
 * Response contract of `/api/mcp/*`. The prism-mcp repo mirrors these schemas.
 * Units: money is US dollars and percentages are percent, both as decimal strings; dates are ET.
 */

const usd = (what: string) => z.string().describe(`${what}, US dollars, decimal string`);
const etDate = (what: string) => z.string().describe(`${what}, YYYY-MM-DD, Eastern Time`);
const etTime = (what: string) => z.string().describe(`${what}, "YYYY-MM-DD HH:MM ET", Eastern Time`);

const asOf = etTime("When this response was produced");
const role = z.enum(ROLES);
const heldVia = z.enum(["direct", "funds"]).nullable().describe("How the stock is held now in the portfolio, or null; never amounts");
const mode = z.enum(["sample", "personal"]);

export const ScorePart = z.strictObject({ label: z.string(), points: z.number().int() });

const num = (what: string) => z.string().nullable().describe(`${what}, decimal string; null when unavailable (see null_reasons)`);

/** Public market data only: nothing about holdings. Added with M9; null on a signal that has none. */
export const EnrichmentItem = z.strictObject({
  status: z.enum(["ok", "partial", "failed", "timeout"]).describe("ok: every applicable half worked; partial: one did; timeout: still being fetched"),
  as_of: etTime("When the snapshot was taken"),
  close: num("Latest split-adjusted close, US dollars"),
  close_date: z.string().nullable().describe("Trading day of the close, YYYY-MM-DD"),
  dma200: num("200-day average of closes"),
  pct_vs_dma: num("Close against the 200-day average, percent (-7.8 means 7.8% below)"),
  high_52w: num("Highest close of the last 252 trading days"),
  low_52w: num("Lowest close of the last 252 trading days"),
  pos_52w: num("Where the close sits between the 52-week low (0) and high (100), percent"),
  eps_ttm: num("Trailing-12-month EPS, the sum of four quarters (approximate when share counts change)"),
  eps_basis: z.enum(["diluted", "basic"]).nullable().describe("Which EPS tag the quarters came from"),
  eps_q4_derived: z.boolean().describe("True when a fourth quarter was derived as the full year less nine months"),
  pe_ttm: num("Close over eps_ttm; null (n/m) when EPS is zero or negative"),
  pe_at_insider_price: num("The insider's average price over eps_ttm"),
  bvps: num("Book value per share: latest equity over shares outstanding"),
  pb: num("Close over bvps; null (n/m) when equity is zero or negative"),
  equity_includes_nci: z.boolean().nullable().describe("True when the equity used still includes non-controlling interests"),
  fundamentals_period_end: z.string().nullable().describe("End of the latest quarter used, YYYY-MM-DD"),
  price_source: z.string().nullable().describe("Price provider name (mock on the sample stack)"),
  null_reasons: z.record(z.string(), z.string()).describe("For each null field, why (for example eps_not_meaningful, backfill_no_price)"),
});

/**
 * Past price returns after a filing (SignalPrism 0.5.0): plan section 8 shape, camelCase on purpose. Percentages and
 * percentage points are decimal strings. `baseDate` and `targetDate` are null while the first close after the filing
 * is not in the price data yet (a pending horizon): needs prism-mcp 0.7.4+.
 */
export const ReturnsHorizonItem = z.strictObject({
  days: z.number().int(),
  status: z.enum(["ok", "pending", "unavailable"]),
  reason: z
    .enum(["no_price_ticker", "not_found", "out_of_range", "no_bars_after", "missing_bar"])
    .nullable()
    .describe("Why the horizon is unavailable; null when ok or pending"),
  targetDate: etDate("Horizon date: base date plus the horizon in calendar days").nullable(),
  priceDate: etDate("Last trading day on or before the target date, the day the return is measured").nullable(),
  returnPct: num("Stock price return from the base close, percent, 4 decimals"),
  benchmarkReturnPct: num("Benchmark price return over the same dates, percent"),
  excessPp: num("Stock return minus benchmark return, percentage points"),
});

export const ReturnsItem = z.strictObject({
  basis: z.literal("price_return_split_adjusted").describe("Split-adjusted price return; dividends are not included on either side"),
  benchmark: z.string(),
  baseDate: etDate("First trading day after the filing, whose close is the base").nullable(),
  horizons: z.array(ReturnsHorizonItem),
});

export const SignalItem = z.strictObject({
  ticker: z.string().nullable(),
  company: z.string().nullable(),
  insiders: z.array(z.string()).describe("Owner names; more than one for a joint filing"),
  role: role.describe("Highest role among the owners"),
  title_raw: z.string().nullable().describe("Officer title as filed"),
  shares: z.string().describe("Shares bought, decimal string"),
  value_usd: usd("Total value of the open-market purchase lines (shares x price)"),
  avg_price: usd("Weighted average price per share"),
  pct_increase: z
    .string()
    .nullable()
    .describe('Holdings increase as a percentage string: "4.1553" means 4.1553%, not 0.041553; null when unknown or new position'),
  new_position: z.boolean().describe("True when the insider held nothing of this security before; pct_increase is then null"),
  txn_date: etDate("Earliest purchase date"),
  filed_at: etDate("SEC filing date"),
  form_type: z.string().describe('"4" or "4/A"'),
  score: z.number().int(),
  score_parts: z.array(ScorePart).describe("Score breakdown; the points sum to score"),
  badges: z.array(z.string()).describe("late, indirect, non-common, plan:<kind>, plan-suspected, round-trip, cluster"),
  round_trip: z.boolean().describe("True when shares sold the same day offset the purchase (market-making or a hedge, not conviction); never alerted or clustered"),
  sold_same_day_shares: z.string().describe('Shares sold on the purchase date(s) in the same filing, decimal string; "0" when none'),
  rule_match: z.boolean().describe("Matches the default alert rule"),
  held_via: heldVia,
  sec_url: z.string().describe("Link to the filing index on SEC EDGAR"),
  enrichment: EnrichmentItem.nullable().describe("Price and valuation snapshot taken when the signal was stored; null when absent"),
  returns: ReturnsItem.nullable().describe("Past price returns after the filing; null for plan buys, round trips and superseded signals"),
});

export const SignalsResponse = z.strictObject({
  as_of: asOf,
  filters: z.strictObject({
    days: z.number().int().describe("Filed within this many days before today (ET)"),
    min_score: z.number().int(),
    role: role.nullable(),
    held_only: z.boolean(),
    watched_only: z.boolean().describe("Only companies currently active on the watch list; on by default, off adds signals of removed companies"),
    include_plan: z.boolean().describe("Include plan buys (10b5-1, ESPP, DRIP, 401(k)); off by default"),
    include_round_trips: z.boolean().describe("Include round trips (a purchase offset by a same-day sale); off by default"),
  }),
  count: z.number().int(),
  truncated: z.boolean().describe("True when the 200-row cap was reached, so older or lower rows may be missing"),
  signals: z.array(SignalItem),
});

export const ClusterMember = z.strictObject({
  insider: z.string(),
  role,
  value_usd: usd("Value of this insider's purchase"),
  shares: z.string().optional().describe("Shares bought, decimal string, summed the same way as signal.shares; added in 0.3.3"),
  txn_date: etDate("Purchase date"),
});

export const ClusterItem = z.strictObject({
  ticker: z.string().nullable(),
  company: z.string().nullable(),
  window_start: etDate("First purchase in the cluster"),
  window_end: etDate("Last purchase in the cluster"),
  insider_count: z.number().int().describe("Distinct insiders; at least 2, at least one officer"),
  total_value_usd: usd("Total value of all member purchases"),
  held_via: heldVia,
  members: z.array(ClusterMember),
});

export const ClustersResponse = z.strictObject({
  as_of: asOf,
  filters: z.strictObject({ days: z.number().int().describe("Window ended within this many days before today (ET)") }),
  clusters: z.array(ClusterItem),
});

export const TickerResponse = z.strictObject({
  as_of: asOf,
  ticker: z.string(),
  company: z.string().nullable(),
  held_via: heldVia,
  since: etDate("Signals filed on or after this date (last 12 months)"),
  plan_count: z.number().int().describe("How many of the signals are plan buys"),
  round_trip_count: z.number().int().describe("How many of the signals are round trips (kept here, flagged)"),
  signals: z.array(SignalItem).describe("Includes plan buys, flagged by a plan:<kind> badge"),
  clusters: z.array(ClusterItem),
});

export const StatusResponse = z.strictObject({
  as_of: asOf,
  stack: mode.describe("sample (mock data) or personal"),
  companies_watched: z.number().int(),
  last_poll: z
    .strictObject({
      started_at: etTime("Poll start"),
      finished_at: etTime("Poll end").nullable(),
      new_filings: z.number().int(),
      new_signals: z.number().int(),
      errors: z.number().int(),
    })
    .nullable(),
  last_success_at: etTime("Last poll run that finished and mostly worked").nullable(),
  paused_until: etTime("SEC polling is paused until").nullable(),
  parse_errors: z.number().int().describe("Filings stored with a parse error"),
  folioprismExposure: z
    .enum(["available", "unavailable", "not_configured"])
    .describe("FolioPrism exposure lookup for held-via-funds labels: available (FolioPrism 1.5.0+), unavailable, or not_configured"),
  returns: z
    .strictObject({
      lastFillAt: etTime("When the last returns fill run finished").nullable(),
      ok30: z.number().int().describe("Signals with an ok 30-day return"),
      ok90: z.number().int().describe("Signals with an ok 90-day return"),
      pending: z.number().int().describe("Horizon rows still waiting for data, 30 and 90 days together"),
      unavailable: z.number().int().describe("Horizon rows with no return and a reason, 30 and 90 days together"),
    })
    .describe("Returns after filing: counts of horizon rows, never the numbers"),
});

export type EnrichmentItem = z.infer<typeof EnrichmentItem>;
export type ReturnsItem = z.infer<typeof ReturnsItem>;
export type SignalItem = z.infer<typeof SignalItem>;
export type SignalsResponse = z.infer<typeof SignalsResponse>;
export type ClusterItem = z.infer<typeof ClusterItem>;
export type ClustersResponse = z.infer<typeof ClustersResponse>;
export type TickerResponse = z.infer<typeof TickerResponse>;
export type StatusResponse = z.infer<typeof StatusResponse>;
