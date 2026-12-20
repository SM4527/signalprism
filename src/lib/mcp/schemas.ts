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

/**
 * Followed-investor additions (SignalPrism 0.6.0). Top-level keys follow the casing of the object they join (signal items are
 * snake_case, status is camelCase); nested objects and the new endpoints are camelCase. Only the booleans/labels
 * `onWatchlist` and `heldVia` describe the user's portfolio, never amounts. Investor positions are public filing data.
 */
export const SuperinvestorItem = z.strictObject({
  investors: z.array(z.string()).describe("Display names of the followed investors behind the badge, sorted"),
  basis: z.string().describe('"13F 2026-09-30" (period end of the latest 13F, when any investor qualifies by 13F) or "13D" (open 13D/13G stake only)'),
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
  security_class: z.string().nullable().describe('Share class the buys name, e.g. "Class A" (a Table II convertible-class buy shows here); null when the title names none or the signal predates 0.6.1'),
  badges: z.array(z.string()).describe("late, indirect, non-common, plan:<kind>, plan-suspected, round-trip, cluster"),
  round_trip: z.boolean().describe("True when shares sold the same day offset the purchase (market-making or a hedge, not conviction); never alerted or clustered"),
  sold_same_day_shares: z.string().describe('Shares sold on the purchase date(s) in the same filing, decimal string; "0" when none'),
  rule_match: z.boolean().describe("Matches the default alert rule"),
  held_via: heldVia,
  sec_url: z.string().describe("Link to the filing index on SEC EDGAR"),
  enrichment: EnrichmentItem.nullable().describe("Price and valuation snapshot taken when the signal was stored; null when absent"),
  returns: ReturnsItem.nullable().describe("Past price returns after the filing; null for plan buys, round trips and superseded signals"),
  source: z.enum(["watchlist", "investor"]).describe("watchlist: an insider of a watch-list company; investor: a followed investor's own Form 4 buy"),
  investor_id: z.number().int().nullable().describe("Followed investor behind an investor-source signal; null otherwise"),
  superinvestor: SuperinvestorItem.nullable().describe("Superinvestor-held badge decided when the signal was created; null without one"),
});

export const SignalsResponse = z.strictObject({
  as_of: asOf,
  filters: z.strictObject({
    days: z.number().int().describe("Filed within this many days before today (ET)"),
    min_score: z.number().int(),
    role: role.nullable(),
    held_only: z.boolean(),
    watched_only: z.boolean().describe("Only companies currently active on the watch list; on by default, off adds signals of removed companies; applies only when source is watchlist"),
    include_plan: z.boolean().describe("Include plan buys (10b5-1, ESPP, DRIP, 401(k)); off by default"),
    include_round_trips: z.boolean().describe("Include round trips (a purchase offset by a same-day sale); off by default"),
    source: z.enum(["watchlist", "investor", "all"]).describe("Which signals: the watch list (default), followed investors' own buys, or both"),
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

export const IssuerItem = z.strictObject({
  cik: z.string().nullable(),
  ticker: z.string().nullable(),
  name: z.string().nullable(),
  onWatchlist: z.boolean().describe("The company is on the watch list (boolean only)"),
  heldVia: heldVia,
});

export const StakeItem = z.strictObject({
  accession: z.string(),
  filerCik: z.string().nullable().optional().describe("The followed filer CIK that filed it"),
  formType: z.string().describe('"SCHEDULE 13D", "SCHEDULE 13D/A", "SCHEDULE 13G", "SCHEDULE 13G/A" or a legacy "SC 13D"/"SC 13G" form'),
  issuer: IssuerItem,
  stakePct: z.string().nullable().describe("Highest percent of class among the investor's reporting persons, percent as decimal string; null for a legacy filing"),
  prevStakePct: z.string().nullable().describe("Percent of the same filer's previous structured filing on the same issuer and class; null when none. Never chained across different filers of one investor"),
  open: z.boolean().describe("Issuer level, the same on every row of an issuer: the investor has an open stake, i.e. any of its filers' latest filing on the issuer is at or above 5%"),
  eventDate: etDate("Date of the event that required the filing").nullable(),
  filedAt: etDate("SEC filing date"),
  isLegacy: z.boolean().describe("Legacy SC 13D/13G: link only, never alerted"),
  excluded: z.boolean().describe("The issuer is excluded for this investor: shown, never alerted, never a badge"),
  secUrl: z.string(),
});

export const TradeItem = z.strictObject({
  accession: z.string(),
  issuer: IssuerItem,
  ownerName: z.string(),
  side: z.enum(["buy", "sell"]),
  txnDate: etDate("Transaction date").nullable(),
  filedAt: etDate("SEC filing date"),
  shares: z.string(),
  price: usd("Price per share"),
  valueUsd: usd("Shares x price"),
  plan10b51: z.boolean(),
  excluded: z.boolean(),
  secUrl: z.string(),
});

const kindText = z.string().describe("new, added, trimmed, exited, unchanged or not_reported (a plain string: more kinds may come)");
const countInt = z.number().int().min(0);

export const ChangeItem = z.strictObject({
  ticker: z.string().nullable().describe("Null when the issuer is unresolved"),
  name: z.string().describe("The issuer's name as the 13F gives it"),
  cusip: z.string(),
  previousCusip: z.string().nullable().describe("Set when the CUSIP changed and the old and new rows were paired"),
  kind: kindText,
  sharesPrev: z.string().nullable(),
  sharesNow: z.string().nullable(),
  sharesChange: z.string().nullable().describe("Split-adjusted share change, decimal string; kind comes from shares, never value"),
  sharesChangePct: z.string().nullable().describe("Percent, 4 decimals"),
  valueUsdPrev: usd("Reported value, previous quarter").nullable(),
  valueUsdNow: usd("Reported value, this quarter").nullable(),
  pctOfPortfolioPrev: z.string().nullable().describe("Percent of the investor's 13F portfolio, 4 decimals"),
  pctOfPortfolioNow: z.string().nullable(),
  splitRatio: z.string().nullable().describe('e.g. "10-for-1" when a split was detected from the filings'),
  amended: z.boolean(),
  excluded: z.boolean().describe("The issuer is excluded for this investor: diffed and shown, never in summaries"),
  note: z.string().nullable().describe('Split check, "CUSIP changed", "previous period incomplete (filer missing)"'),
});

export const ChangeCounts = z.strictObject({ new: countInt, added: countInt, trimmed: countInt, exited: countInt, unchanged: countInt, notReported: countInt });

export const F13PeriodItem = z.strictObject({
  period: etDate("Quarter end"),
  previousPeriod: etDate("Previous quarter end").nullable(),
  status: z.string().describe("complete, waiting, filer_missing or no_previous (a plain string)"),
  deadline: etDate("13F deadline (45 days after quarter end, rolled past weekends and federal holidays)").nullable(),
  filers: z.array(z.strictObject({ cik: z.string(), label: z.string(), state: z.string().describe("filed, waiting, missing, reported_elsewhere, retired or ignored"), accession: z.string().nullable() })),
});

export const ChangesItem = z.strictObject({
  period: etDate("Quarter end"),
  previousPeriod: etDate("Previous quarter end").nullable(),
  final: z.boolean().describe("This period and the previous one are complete: the diff will not move except by an amendment"),
  counts: ChangeCounts,
  items: z.array(ChangeItem),
  itemsTotal: countInt,
  summarySentAt: etTime("When the quarter summary was queued").nullable(),
  correctedAt: etTime("When the last correction was queued").nullable(),
});

export const HoldingItem = z.strictObject({
  cusip: z.string(),
  nameOfIssuer: z.string(),
  issuer: IssuerItem.describe("Resolved company; cik, ticker and onWatchlist are null/false when the CUSIP is unresolved"),
  shares: z.string(),
  valueUsd: usd("Reported value"),
  pctOfPortfolio: z.string().describe("Percent of the reported 13F portfolio, 4 decimals"),
  excluded: z.boolean(),
});

const FilerItem = z.strictObject({ cik: z.string(), label: z.string().nullable() });

export const InvestorSummaryItem = z.strictObject({
  slug: z.string(),
  displayName: z.string(),
  style: z.string().nullable(),
  enabled: z.boolean(),
  filers: z.array(FilerItem),
  latest13f: z.strictObject({ period: etDate("Period of report"), filedAt: etDate("Filed") }).nullable(),
  openStakes: z.number().int().describe("Issuers where the last structured 13D/13G filing is at least 5% of the class"),
  lastActivity: etDate("Newest stake, Form 4 or 13F filing").nullable(),
  latestChanges: z.strictObject({ period: etDate("Quarter end"), previousPeriod: etDate("Previous quarter end").nullable(), final: z.boolean(), counts: ChangeCounts }).nullable().optional().describe("Counts of the newest quarter that has a diff"),
  filerIssues: z.array(z.strictObject({ filerCik: z.string(), label: z.string(), period: etDate("Quarter end"), kind: z.string(), detail: z.string().nullable() })).nullable().optional().describe("Open filer flags (13F missing, holdings reported by an unfollowed manager)"),
  recent: z.strictObject({ stakes: z.array(StakeItem), trades: z.array(TradeItem) }).describe("Filed within the requested days"),
});

export const InvestorsResponse = z.strictObject({
  asOf: asOf,
  days: z.number().int(),
  investors: z.array(InvestorSummaryItem),
});

export const InvestorResponse = z.strictObject({
  asOf: asOf,
  slug: z.string(),
  displayName: z.string(),
  style: z.string().nullable(),
  enabled: z.boolean(),
  filers: z.array(FilerItem),
  stakes: z.array(StakeItem).describe("Newest first, at most 200"),
  trades: z.array(TradeItem).describe("Form 4 buys and sells, newest first, at most 100; sells are never alerted"),
  f13: z
    .strictObject({
      period: etDate("Period of report of the latest 13F"),
      filedAt: etDate("Filed"),
      totalValueUsd: usd("Reported portfolio value"),
      holdingCount: z.number().int(),
      holdings: z.array(HoldingItem).describe("Top 50 by value"),
      newHoldingsPending: z.boolean().describe("A 13F-HR/A NEW HOLDINGS for the period is stored but not merged"),
    })
    .nullable()
    .describe("A 13F is a past position up to 45 days old, not a recommendation"),
  excludedIssuers: z.array(z.strictObject({ issuer: IssuerItem, addedBy: z.enum(["ticker", "cusip", "manual"]), sourceValue: z.string().nullable() })),
  unresolvedExclusions: z.array(z.string()).describe("Exclusions that did not resolve to a company yet"),
  f13Period: F13PeriodItem.nullable().optional().describe("The newest stored 13F quarter with its status and each filer's state, so a partly filed quarter or a missing filer is visible"),
  changes: ChangesItem.nullable().optional().describe("Quarter-over-quarter changes of that quarter; null when it has no diff (no_previous, waiting). Positions are summed across the investor's filers"),
  optionRowsCount: countInt.nullable().optional().describe("Put/call and PRN rows of the current 13F, stored and never counted as holdings"),
});

export const BigInvestorItem = z.strictObject({
  slug: z.string(),
  displayName: z.string(),
  excluded: z.boolean().describe("The issuer is excluded for this investor (stored and shown, never alerted, never a badge)"),
  stake: z
    .strictObject({
      formType: z.string(), stakePct: z.string(), prevStakePct: z.string().nullable(), filedAt: etDate("Filed"), eventDate: etDate("Event").nullable(), secUrl: z.string(),
    })
    .nullable()
    .describe("Open stake: last structured 13D/13G filing at or above 5%"),
  f13: z.strictObject({ period: etDate("Period of report"), shares: z.string(), valueUsd: usd("Reported value") }).nullable().describe("Holding in the latest 13F"),
  change: z
    .strictObject({ period: etDate("Quarter end"), previousPeriod: etDate("Previous quarter end").nullable(), kind: kindText, sharesChange: z.string().nullable(), sharesChangePct: z.string().nullable(), splitRatio: z.string().nullable() })
    .nullable()
    .optional()
    .describe("This issuer's change in the investor's current quarter"),
  trades: z.array(TradeItem),
});

export const TickerResponse = z.strictObject({
  as_of: asOf,
  tracked: z.boolean().describe("false: the ticker is not on the watch list; only `investors` is filled (no signals, clusters or enrichment)"),
  ticker: z.string(),
  company: z.string().nullable(),
  held_via: heldVia,
  since: etDate("Signals filed on or after this date (last 12 months)"),
  plan_count: z.number().int().describe("How many of the signals are plan buys"),
  round_trip_count: z.number().int().describe("How many of the signals are round trips (kept here, flagged)"),
  signals: z.array(SignalItem).describe("Includes plan buys, flagged by a plan:<kind> badge"),
  clusters: z.array(ClusterItem),
  investors: z.array(BigInvestorItem).nullable().describe("Big investors card: enabled followed investors with a stake, a 13F holding or Form 4 trades here; null when none"),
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
  investors: z
    .strictObject({
      followed: z.number().int().describe("Enabled followed investors"),
      lastPollAt: etTime("Last filer poll").nullable(),
      unresolvedCusips: z.number().int(),
      unresolvedExclusions: z.number().int(),
      parseErrors: z.number().int().describe("Filer filings stored as a parse error"),
      f13: z
        .strictObject({ wavePeriod: etDate("Newest quarter whose 13F deadline is in the last 120 days or ahead"), deadline: etDate("Its deadline"), complete: countInt, waiting: countInt, filersMissing: countInt })
        .nullable()
        .optional()
        .describe("The current 13F filing wave"),
    })
    .describe("Followed investors: counts only"),
});

export const InvestorChangesResponse = z.strictObject({
  investor: z.strictObject({ slug: z.string(), displayName: z.string() }),
  f13Period: F13PeriodItem.nullable(),
  changes: ChangesItem.extend({ itemsMatching: countInt.describe("Items of the period matching `kinds`, before `limit`") }).nullable().describe("Null when the period has no diff (no_previous, waiting). counts and itemsTotal are for the whole period"),
  availablePeriods: z.array(z.string()).describe("Stored quarters, newest first"),
});

export const AllChangesResponse = z.strictObject({
  period: etDate("Quarter end").nullable(),
  previousPeriod: etDate("Previous quarter end").nullable(),
  investors: z.array(
    z.strictObject({
      slug: z.string(),
      displayName: z.string(),
      status: z.string().describe("complete, waiting, filer_missing, no_previous, or not_on_file when the investor has no such quarter"),
      final: z.boolean().optional().describe("Same rule as `changes.final` on the investor endpoint. Present only on a row that carries a diff; omitted otherwise"),
      filers: F13PeriodItem.shape.filers.describe("Each filer's state for the quarter, as in `f13Period.filers`; empty when the investor has no such quarter"),
      counts: ChangeCounts.nullable(),
      itemsMatching: countInt,
      items: z.array(ChangeItem),
    }),
  ),
});

export type ChangeItem = z.infer<typeof ChangeItem>;
export type InvestorChangesResponse = z.infer<typeof InvestorChangesResponse>;
export type AllChangesResponse = z.infer<typeof AllChangesResponse>;
export type InvestorsResponse = z.infer<typeof InvestorsResponse>;
export type InvestorResponse = z.infer<typeof InvestorResponse>;
export type BigInvestorItem = z.infer<typeof BigInvestorItem>;
export type StakeItem = z.infer<typeof StakeItem>;
export type TradeItem = z.infer<typeof TradeItem>;
export type IssuerItem = z.infer<typeof IssuerItem>;
export type EnrichmentItem = z.infer<typeof EnrichmentItem>;
export type ReturnsItem = z.infer<typeof ReturnsItem>;
export type SignalItem = z.infer<typeof SignalItem>;
export type SignalsResponse = z.infer<typeof SignalsResponse>;
export type ClusterItem = z.infer<typeof ClusterItem>;
export type ClustersResponse = z.infer<typeof ClustersResponse>;
export type TickerResponse = z.infer<typeof TickerResponse>;
export type StatusResponse = z.infer<typeof StatusResponse>;
