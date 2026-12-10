import type Database from "better-sqlite3";
import { z } from "zod";
import { formatEt } from "../format.ts";
import { clustersSince, type ClusterDetail } from "../queries/clusters.ts";
import { listWatchlist, resolveCompany } from "../queries/companies.ts";
import { DEFAULT_FILTERS, MAX_ROWS, listSignals, signalsForIssuer, type SignalListRow } from "../queries/signals.ts";
import { parseErrors, returnsApiStatus } from "../queries/status.ts";
import type { ReturnsView } from "../returns/view.ts";
import type { EnrichmentRow } from "../enrich/store.ts";
import { getPollStatus } from "../poll/poll-all.ts";
import { ROLES } from "../sec/roles.ts";
import { filingIndexUrl } from "../sec/links.ts";
import { addDays, monthsBefore } from "../signals/dates.ts";
import {
  ClustersResponse, SignalsResponse, StatusResponse, TickerResponse, type ClusterItem, type EnrichmentItem, type ReturnsItem, type SignalItem,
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
});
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
  badges: badges(s),
  round_trip: s.roundTrip,
  sold_same_day_shares: s.soldSameDayShares,
  rule_match: s.matchesRule,
  held_via: s.heldVia,
  sec_url: filingIndexUrl(s.issuerCik, s.accession),
  enrichment: s.enrichment && enrichmentItem(s.enrichment),
  returns: returnsItem(s.returns),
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
  const filters = { ...DEFAULT_FILTERS, days: q.days, minScore: q.minScore, role: q.role ?? null, heldOnly: q.heldOnly, watchedOnly: q.watchedOnly, hidePlan: !q.includePlan, hideRoundTrips: !q.includeRoundTrips, sources: "watchlist" as const };
  const rows = listSignals(db, filters, etToday(now));
  return SignalsResponse.parse({
    as_of: etNow(now),
    filters: { days: q.days, min_score: q.minScore, role: q.role ?? null, held_only: q.heldOnly, watched_only: q.watchedOnly, include_plan: q.includePlan, include_round_trips: q.includeRoundTrips },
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

/** Last 12 months of one company; null when the symbol resolves to no company (see `resolveCompany`). */
export function buildTicker(db: Database.Database, symbol: string, now: Date): TickerResponse | null {
  const company = resolveCompany(db, symbol);
  if (!company) return null;
  // Until the investor screens (10e) the API knows only the watch list: an issuer that is only followed does not exist here.
  const active = db.prepare("SELECT active FROM company WHERE cik = ?").pluck().get(company.cik) === 1;
  if (!active && !db.prepare("SELECT 1 FROM signal WHERE issuer_cik = ? AND source = 'watchlist'").get(company.cik)) return null;
  const since = monthsBefore(etToday(now), 12);
  const signals = signalsForIssuer(db, company.cik, "watchlist").filter((s) => s.filedAt >= since);
  return TickerResponse.parse({
    as_of: etNow(now),
    ticker: company.ticker,
    company: company.name,
    held_via: company.inDirect ? "direct" : company.inFunds ? "funds" : null,
    since,
    plan_count: signals.filter((s) => s.planKind).length,
    round_trip_count: signals.filter((s) => s.roundTrip).length,
    signals: signals.map(signalItem),
    clusters: clustersSince(db, since, company.cik).map(clusterItem),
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
    returns: (({ lastFinishedAt, ...counts }) => ({ lastFillAt: lastFinishedAt && formatEt(lastFinishedAt), ...counts }))(returnsApiStatus(db)),
  });
}
