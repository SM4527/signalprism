import type Database from "better-sqlite3";
import { z } from "zod";
import { formatEt } from "../format.ts";
import { clustersSince, type ClusterDetail } from "../queries/clusters.ts";
import { listWatchlist, resolveCompany, resolveUntracked } from "../queries/companies.ts";
import {
  getInvestor, investorStatus, investorsForIssuer, listInvestors, recentEvents,
  type BigInvestorEntry, type IssuerRef, type StakeRow, type TradeRow,
} from "../queries/investors.ts";
import { DEFAULT_FILTERS, MAX_ROWS, listSignals, signalsForIssuer, type SignalListRow } from "../queries/signals.ts";
import { parseErrors, returnsApiStatus } from "../queries/status.ts";
import type { ReturnsView } from "../returns/view.ts";
import type { EnrichmentRow } from "../enrich/store.ts";
import { getPollStatus } from "../poll/poll-all.ts";
import { ROLES } from "../sec/roles.ts";
import { filingIndexUrl } from "../sec/links.ts";
import { addDays, monthsBefore } from "../signals/dates.ts";
import {
  BigInvestorItem, ClustersResponse, InvestorResponse, InvestorsResponse, SignalsResponse, StatusResponse, TickerResponse,
  type ClusterItem, type EnrichmentItem, type IssuerItem, type ReturnsItem, type SignalItem, type StakeItem, type TradeItem,
} from "./schemas.ts";

const flag = z.enum(["1", "true", "0", "false"]).transform((v) => v === "1" || v === "true");
const days = z.coerce.number().int().min(1).max(400);

export const SignalsQuery = z.strictObject({
  days: days.default(30),
  minScore: z.coerce.number().int().min(0).default(0),
  role: z.enum(ROLES).optional(),
  heldOnly: flag.default(false),
  watchedOnly: flag.default(true),
  includePlan: flag.default(false),
  includeRoundTrips: flag.default(false),
  source: z.enum(["watchlist", "investor", "all"]).default("watchlist"),
});
export const TickerQuery = z.strictObject({ source: z.enum(["watchlist", "all"]).default("watchlist") });
export const InvestorsQuery = z.strictObject({ days: days.default(30) });
export const ClustersQuery = z.strictObject({ days: days.default(30) });

const etNow = (now: Date) => formatEt(now.toISOString());
const etToday = (now: Date) => etNow(now).slice(0, 10);

function badges(s: SignalListRow): string[] {
  return [
    s.late && "late",
    s.indirect && "indirect",
    s.nonCommon && "non-common",
    s.planKind && `plan:${s.planKind}`,
    s.planSuspected && "plan-suspected",
    s.roundTrip && "round-trip",
    s.inCluster && "cluster",
  ].filter((b): b is string => !!b);
}

const enrichmentItem = (e: EnrichmentRow): EnrichmentItem => ({
  status: e.status,
  as_of: formatEt(e.asOf),
  close: e.close,
  close_date: e.closeDate,
  dma200: e.dma200,
  pct_vs_dma: e.pctVsDma,
  high_52w: e.high52w,
  low_52w: e.low52w,
  pos_52w: e.pos52w,
  eps_ttm: e.epsTtm,
  eps_basis: e.epsBasis,
  eps_q4_derived: e.epsQ4Derived,
  pe_ttm: e.peTtm,
  pe_at_insider_price: e.peAtInsiderPrice,
  bvps: e.bvps,
  pb: e.pb,
  equity_includes_nci: e.equityIncludesNci,
  fundamentals_period_end: e.fundamentalsPeriodEnd,
  price_source: e.priceSource,
  null_reasons: Object.fromEntries(Object.entries(e.reasons.fields).flatMap(([k, v]) => (v ? [[k, v]] : []))),
});

/** One-to-one: the view's two return fields are renamed to the contract's and `basis` is added; no value is touched. */
export const returnsItem = (v: ReturnsView | null): ReturnsItem | null =>
  v && {
    basis: "price_return_split_adjusted",
    benchmark: v.benchmark ?? "",
    baseDate: v.baseDate,
    horizons: v.horizons.map((h) => ({
      days: h.days, status: h.status, reason: h.reason, targetDate: h.targetDate, priceDate: h.priceDate,
      returnPct: h.retPct, benchmarkReturnPct: h.benchRetPct, excessPp: h.excessPp,
    })),
  };

export const signalItem = (s: SignalListRow): SignalItem => ({
  ticker: s.ticker,
  company: s.issuerName,
  insiders: s.ownerNames,
  role: s.role,
  title_raw: s.titleRaw,
  shares: s.shares,
  value_usd: s.value,
  avg_price: s.avgPrice,
  pct_increase: s.pctIncrease,
  new_position: s.newPosition,
  txn_date: s.txnDate,
  filed_at: s.filedAt,
  form_type: s.formType,
  score: s.score,
  score_parts: s.parts,
  security_class: s.securityClass,
  badges: badges(s),
  round_trip: s.roundTrip,
  sold_same_day_shares: s.soldSameDayShares,
  rule_match: s.matchesRule,
  held_via: s.heldVia,
  sec_url: filingIndexUrl(s.issuerCik, s.accession),
  enrichment: s.enrichment && enrichmentItem(s.enrichment),
  returns: returnsItem(s.returns),
  source: s.source,
  investor_id: s.investorId,
  superinvestor: superinvestorItem(s),
});

/**
 * `basis` is one string: "13F <latest period among the qualifying investors>" when any qualifies by 13F, otherwise "13D".
 * Investor names come from the stored badge (decided at creation, never rescored).
 */
export function superinvestorItem(s: SignalListRow): SignalItem["superinvestor"] {
  if (!s.superinvestorBasis || s.superinvestorBasis.length === 0) return null;
  const periods = s.superinvestorBasis.flatMap((b) => b.basis.flatMap((x) => (x.startsWith("13F ") ? [x.slice(4)] : [])));
  return {
    investors: s.superinvestorBasis.map((b) => b.investor),
    basis: periods.length > 0 ? `13F ${periods.sort().at(-1)}` : "13D",
  };
}

const issuerItem = (i: IssuerRef): IssuerItem => ({ cik: i.cik, ticker: i.ticker, name: i.name, onWatchlist: i.onWatchlist, heldVia: i.heldVia });
const stakeItem = (s: StakeRow): StakeItem => ({
  accession: s.accession, formType: s.formType, issuer: issuerItem(s.issuer), stakePct: s.stakePct, prevStakePct: s.prevStakePct, open: s.open,
  eventDate: s.eventDate, filedAt: s.filedAt.slice(0, 10), isLegacy: s.isLegacy, excluded: s.excluded, secUrl: s.docUrl,
});
const tradeItem = (t: TradeRow): TradeItem => ({
  accession: t.accession, issuer: issuerItem(t.issuer), ownerName: t.ownerName, side: t.code === "P" ? "buy" : "sell", txnDate: t.txnDate,
  filedAt: t.filedAt.slice(0, 10), shares: t.shares, price: t.price, valueUsd: t.valueUsd, plan10b51: t.plan10b51, excluded: t.excluded,
  secUrl: t.issuer.cik ? filingIndexUrl(t.issuer.cik, t.accession) : "",
});
const bigInvestorItem = (e: BigInvestorEntry): BigInvestorItem => ({
  slug: e.slug, displayName: e.displayName, excluded: e.excluded,
  stake: e.stake && {
    formType: e.stake.formType, stakePct: e.stake.stakePct, prevStakePct: e.stake.prevStakePct, filedAt: e.stake.filedAt.slice(0, 10),
    eventDate: e.stake.eventDate, secUrl: e.stake.docUrl,
  },
  f13: e.f13,
  trades: e.trades.map(tradeItem),
});

const clusterItem = (c: ClusterDetail): ClusterItem => ({
  ticker: c.ticker,
  company: c.company,
  window_start: c.windowStart,
  window_end: c.windowEnd,
  insider_count: c.insiderCount,
  total_value_usd: c.totalValue,
  held_via: c.heldVia,
  members: c.members.map((m) => ({ insider: m.insider, role: m.role, value_usd: m.value, shares: m.shares, txn_date: m.txnDate })),
});

export function buildSignals(db: Database.Database, q: z.infer<typeof SignalsQuery>, now: Date): SignalsResponse {
  const filters = { ...DEFAULT_FILTERS, days: q.days, minScore: q.minScore, role: q.role ?? null, heldOnly: q.heldOnly, watchedOnly: q.watchedOnly, hidePlan: !q.includePlan, hideRoundTrips: !q.includeRoundTrips, sources: q.source };
  const rows = listSignals(db, filters, etToday(now));
  return SignalsResponse.parse({
    as_of: etNow(now),
    filters: { days: q.days, min_score: q.minScore, role: q.role ?? null, held_only: q.heldOnly, watched_only: q.watchedOnly, include_plan: q.includePlan, include_round_trips: q.includeRoundTrips, source: q.source },
    count: rows.length,
    truncated: rows.length === MAX_ROWS,
    signals: rows.map(signalItem),
  });
}

export function buildClusters(db: Database.Database, q: z.infer<typeof ClustersQuery>, now: Date): ClustersResponse {
  return ClustersResponse.parse({
    as_of: etNow(now),
    filters: { days: q.days },
    clusters: clustersSince(db, addDays(etToday(now), -q.days)).map(clusterItem),
  });
}

/**
 * Last 12 months of one company; null when the symbol resolves to no company (see `resolveCompany`). A company that is only
 * followed (an investor's Form 4 issuer, `active = 0`) is unknown here unless `source` is `all`.
 */
export function buildTicker(db: Database.Database, symbol: string, now: Date, source: "watchlist" | "all" = "watchlist"): TickerResponse | null {
  const company = resolveCompany(db, symbol);
  if (!company) return buildUntrackedTicker(db, symbol, now);
  const active = db.prepare("SELECT active FROM company WHERE cik = ?").pluck().get(company.cik) === 1;
  const known =
    active ||
    db.prepare("SELECT 1 FROM signal WHERE issuer_cik = ? AND source = 'watchlist'").get(company.cik) ||
    (source === "all" && (db.prepare("SELECT 1 FROM signal WHERE issuer_cik = ?").get(company.cik) || db.prepare("SELECT 1 FROM company WHERE cik = ? AND in_followed = 1").get(company.cik)));
  if (!known) return buildUntrackedTicker(db, symbol, now, company.cik);
  const since = monthsBefore(etToday(now), 12);
  const signals = signalsForIssuer(db, company.cik, source).filter((s) => s.filedAt >= since);
  const big = investorsForIssuer(db, company.cik);
  return TickerResponse.parse({
    as_of: etNow(now),
    tracked: true,
    ticker: company.ticker,
    company: company.name,
    held_via: company.inDirect ? "direct" : company.inFunds ? "funds" : null,
    since,
    plan_count: signals.filter((s) => s.planKind).length,
    round_trip_count: signals.filter((s) => s.roundTrip).length,
    signals: signals.map(signalItem),
    clusters: clustersSince(db, since, company.cik).map(clusterItem),
    investors: big.length > 0 ? big.map(bigInvestorItem) : null,
  });
}

/**
 * A ticker that is not on the watch list (no company row, or a followed-only one): resolved through the SEC ticker map,
 * and answered (200, `tracked: false`) only when an enabled followed investor has an open stake or a latest-13F holding
 * in the issuer. Form 4 trades alone do not count (a followed-only issuer stays unknown). Nothing found: null, the
 * same 404 as before.
 */
function buildUntrackedTicker(db: Database.Database, symbol: string, now: Date, knownCik?: string): TickerResponse | null {
  const issuer = knownCik ? { cik: knownCik, ticker: symbol.trim().toUpperCase(), name: null as string | null } : resolveUntracked(db, symbol);
  if (!issuer) return null;
  const big = investorsForIssuer(db, issuer.cik)
    .filter((e) => e.stake !== null || e.f13 !== null)
    .map((e) => ({ ...e, trades: [] }));
  if (big.length === 0) return null;
  const name = issuer.name ?? (db.prepare("SELECT name FROM company WHERE cik = ?").pluck().get(issuer.cik) as string | null | undefined) ?? null;
  return TickerResponse.parse({
    as_of: etNow(now),
    tracked: false,
    ticker: issuer.ticker,
    company: name,
    held_via: null,
    since: monthsBefore(etToday(now), 12),
    plan_count: 0,
    round_trip_count: 0,
    signals: [],
    clusters: [],
    investors: big.map(bigInvestorItem),
  });
}

/** Followed investors with their recent filings (`days`, by filed date). */
export function buildInvestors(db: Database.Database, q: z.infer<typeof InvestorsQuery>, now: Date): InvestorsResponse {
  const events = recentEvents(db, etToday(now), q.days);
  return InvestorsResponse.parse({
    asOf: etNow(now),
    days: q.days,
    investors: listInvestors(db).map((i) => ({
      slug: i.slug, displayName: i.displayName, style: i.style, enabled: i.enabled, filers: i.filers,
      latest13f: i.latest13f && { period: i.latest13f.period, filedAt: i.latest13f.filedAt.slice(0, 10) },
      openStakes: i.openStakes,
      lastActivity: i.lastActivity?.slice(0, 10) ?? null,
      recent: { stakes: (events.get(i.id)?.stakes ?? []).map(stakeItem), trades: (events.get(i.id)?.trades ?? []).map(tradeItem) },
    })),
  });
}

/** One investor by slug; null when unknown. */
export function buildInvestor(db: Database.Database, slug: string, now: Date): InvestorResponse | null {
  const d = getInvestor(db, slug);
  if (!d) return null;
  return InvestorResponse.parse({
    asOf: etNow(now),
    slug: d.slug, displayName: d.displayName, style: d.style, enabled: d.enabled, filers: d.filers,
    stakes: d.stakes.map(stakeItem),
    trades: d.trades.map(tradeItem),
    f13: d.f13 && {
      period: d.f13.period, filedAt: d.f13.filedAt.slice(0, 10), totalValueUsd: d.f13.totalValueUsd, holdingCount: d.f13.holdingCount,
      holdings: d.f13.holdings.map((h) => ({
        cusip: h.cusip, nameOfIssuer: h.nameOfIssuer, issuer: issuerItem(h.issuer), shares: h.shares, valueUsd: h.valueUsd, pctOfPortfolio: h.pctOfPortfolio, excluded: h.excluded,
      })),
      newHoldingsPending: d.f13.unappliedNewHoldings !== null,
    },
    excludedIssuers: d.excludedIssuers.map((e) => ({ issuer: issuerItem(e.issuer), addedBy: e.addedBy, sourceValue: e.sourceValue })),
    unresolvedExclusions: d.unresolvedExclusions,
  });
}

export function buildStatus(
  db: Database.Database,
  mode: "mock" | "live",
  now: Date,
  folioprismExposure: StatusResponse["folioprismExposure"] = "not_configured",
): StatusResponse {
  const { lastRun, pausedUntil, lastSuccessAt } = getPollStatus(db, now);
  return StatusResponse.parse({
    as_of: etNow(now),
    stack: mode === "mock" ? "sample" : "personal",
    companies_watched: listWatchlist(db).length,
    last_poll: lastRun && {
      started_at: formatEt(lastRun.started_at),
      finished_at: lastRun.finished_at && formatEt(lastRun.finished_at),
      new_filings: lastRun.filings_new,
      new_signals: lastRun.signals_new,
      errors: lastRun.errors,
    },
    last_success_at: lastSuccessAt && formatEt(lastSuccessAt),
    paused_until: pausedUntil && formatEt(pausedUntil),
    parse_errors: parseErrors(db, 1_000_000, false).length,
    folioprismExposure,
    investors: (({ lastPollAt, ...rest }) => ({ ...rest, lastPollAt: lastPollAt && formatEt(lastPollAt) }))(investorStatus(db)),
    returns: (({ lastFinishedAt, ...counts }) => ({ lastFillAt: lastFinishedAt && formatEt(lastFinishedAt), ...counts }))(returnsApiStatus(db)),
  });
}
