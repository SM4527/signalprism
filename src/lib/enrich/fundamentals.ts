import { trimmedFactsSchema, type TrimmedFact, type TrimmedFacts } from "../sec/companyfacts-schema.ts";
import { D, daysBetween, fmt4, fmtRatio4, missing, ok, type Dec, type Metric, type NullReason } from "./metric.ts";

/** Quarter and year durations in days, start and end both counted. 52/53-week calendars fit inside them. */
const QUARTER = [80, 100] as const;
const NINE_MONTHS = [260, 290] as const;
const YEAR = [350, 380] as const;
/** Largest gap in days between one quarter's end and the next quarter's start (52/53-week calendars). */
const MAX_GAP_DAYS = 7;
/** A latest quarter that ended this many days before the as-of date is too old to value a price against. */
const STALE_DAYS = 200;
/** Cover-page share counts are dated after the period end; further apart than this they describe another time. */
const SHARES_MAX_DISTANCE_DAYS = 120;

const within = (n: number, [lo, hi]: readonly [number, number]) => n >= lo && n <= hi;
const duration = (f: TrimmedFact) => (f.start ? daysBetween(f.start, f.end) + 1 : -1);

export const parseTrimmedFacts = (json: unknown): TrimmedFacts => trimmedFactsSchema.parse(json);

export interface EpsQuarter {
  start: string;
  end: string;
  val: string;
  /** True when computed as FY less the year-to-date (Q4 is never filed on its own). */
  derived: boolean;
}

export interface TtmEps extends Metric {
  /** Tag the quarters came from; null when no value. */
  tag: "diluted" | "basic" | null;
  /** A quarter was derived (Q4 = FY − 9-month YTD, or FY − Q1 − Q2 − Q3). Stored as `eps_q4_derived`. */
  derivedQ4: boolean;
  /** End of the latest quarter, set whenever one was found, even when the value is null. */
  periodEnd: string | null;
  quarters: EpsQuarter[];
}

interface Failure {
  reason: NullReason;
  periodEnd: string | null;
}

type Attempt = { quarters: EpsQuarter[] } | Failure;

const qDec = (q: { val: string }) => new D(q.val);

/** Quarter-length facts as filed, plus Q4 derived from each fiscal year that has no quarter ending on its end date. */
function quarterCandidates(facts: TrimmedFact[]): EpsQuarter[] {
  const direct = new Map<string, EpsQuarter>();
  const ytd9: TrimmedFact[] = [];
  const years: TrimmedFact[] = [];
  for (const f of facts) {
    const days = duration(f);
    if (within(days, QUARTER)) direct.set(f.end, { start: f.start!, end: f.end, val: f.val, derived: false });
    else if (within(days, NINE_MONTHS)) ytd9.push(f);
    else if (within(days, YEAR)) years.push(f);
  }
  const out = [...direct.values()];
  for (const fy of years) {
    if (direct.has(fy.end)) continue;
    // FY − 9-month YTD: same start, the YTD ends one quarter before the year does.
    const ytd = ytd9.find((y) => y.start === fy.start && within(daysBetween(y.end, fy.end), [QUARTER[0] - 1, QUARTER[1]]));
    if (ytd) {
      out.push({ start: addOneDay(ytd.end), end: fy.end, val: new D(fy.val).minus(ytd.val).toFixed(), derived: true });
      continue;
    }
    // FY − Q1 − Q2 − Q3: three filed quarters laid end to end from the year's start.
    const inside = out
      .filter((q) => !q.derived && q.start >= fy.start! && q.end < fy.end)
      .sort((a, b) => a.end.localeCompare(b.end));
    const three = inside.slice(-3);
    if (three.length === 3 && chains(three) && Math.abs(daysBetween(fy.start!, three[0].start)) <= MAX_GAP_DAYS) {
      const sum = three.reduce((s, q) => s.plus(q.val), new D(0));
      out.push({ start: addOneDay(three[2].end), end: fy.end, val: new D(fy.val).minus(sum).toFixed(), derived: true });
    }
  }
  return out;
}

function addOneDay(iso: string): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

/** True when each quarter starts 0 to 7 days after the previous one ended. */
function chains(ascending: EpsQuarter[]): boolean {
  return ascending.every((q, i) => i === 0 || within(daysBetween(ascending[i - 1].end, q.start) - 1, [0, MAX_GAP_DAYS]));
}

function attempt(facts: TrimmedFact[], asOf: string): Attempt {
  const candidates = quarterCandidates(facts).sort((a, b) => b.end.localeCompare(a.end));
  if (!candidates.length) return { reason: "insufficient_quarters", periodEnd: null };
  const latest = candidates[0];
  if (daysBetween(latest.end, asOf) > STALE_DAYS) return { reason: "fundamentals_stale", periodEnd: latest.end };
  const chain = [latest];
  while (chain.length < 4) {
    const cur = chain[chain.length - 1];
    const prev = candidates.find((c) => c.end < cur.start && within(daysBetween(c.end, cur.start) - 1, [0, MAX_GAP_DAYS]));
    if (!prev) return { reason: "insufficient_quarters", periodEnd: latest.end };
    chain.push(prev);
  }
  return { quarters: chain.reverse() };
}

/**
 * Trailing-twelve-month EPS: the last four contiguous quarters, diluted preferred, basic when diluted cannot
 * make four. Never mixes the two. `asOf` (YYYY-MM-DD) dates the staleness check, so results are deterministic.
 * The sum can be zero or negative; `computeValuation` turns that into "n/m".
 */
export function computeTtmEps(f: TrimmedFacts, asOf: string): TtmEps {
  const tags = [
    ["diluted", f.tags["us-gaap:EarningsPerShareDiluted"] ?? []],
    ["basic", f.tags["us-gaap:EarningsPerShareBasic"] ?? []],
  ] as const;
  let first: Failure | null = null;
  for (const [tag, facts] of tags) {
    if (!facts.length) continue;
    const res = attempt(facts, asOf);
    if ("quarters" in res) {
      const sum = res.quarters.reduce((s, q) => s.plus(qDec(q)), new D(0));
      return {
        ...ok(sum.toFixed()),
        tag,
        derivedQ4: res.quarters.some((q) => q.derived),
        periodEnd: res.quarters[3].end,
        quarters: res.quarters,
      };
    }
    first ??= res;
  }
  const fail = first ?? { reason: "no_eps_facts" as const, periodEnd: null };
  return { ...missing(fail.reason), tag: null, derivedQ4: false, periodEnd: fail.periodEnd, quarters: [] };
}

export type EquityTag = "StockholdersEquity" | "StockholdersEquityLessMinorityInterest" | "StockholdersEquityInclNci";

export interface Bvps extends Metric {
  equityTag: EquityTag | null;
  /** True when the equity used still includes non-controlling interests (no minority-interest figure to remove). */
  equityIncludesNci: boolean | null;
  equityEnd: string | null;
  sharesEnd: string | null;
  sharesSource: "dei" | "us-gaap" | null;
}

const EMPTY_BVPS = { equityTag: null, equityIncludesNci: null, equityEnd: null, sharesEnd: null, sharesSource: null } as const;

const atEnd = (facts: TrimmedFact[] | undefined, end: string): TrimmedFact | undefined => facts?.find((x) => x.end === end);

/** Latest instant equity: StockholdersEquity, else NCI-inclusive equity less MinorityInterest (same date), else NCI-inclusive as-is. */
function pickEquity(f: TrimmedFacts): { value: Dec; tag: EquityTag; includesNci: boolean; end: string } | null {
  const se = f.tags["us-gaap:StockholdersEquity"] ?? [];
  const sei = f.tags["us-gaap:StockholdersEquityIncludingPortionAttributableToNoncontrollingInterest"] ?? [];
  const mi = f.tags["us-gaap:MinorityInterest"];
  const end = [...se, ...sei].reduce((m, x) => (x.end > m ? x.end : m), "");
  if (!end) return null;
  const a = atEnd(se, end);
  if (a) return { value: new D(a.val), tag: "StockholdersEquity", includesNci: false, end };
  const b = atEnd(sei, end)!;
  const minority = atEnd(mi, end);
  if (minority) return { value: new D(b.val).minus(minority.val), tag: "StockholdersEquityLessMinorityInterest", includesNci: false, end };
  return { value: new D(b.val), tag: "StockholdersEquityInclNci", includesNci: true, end };
}

/** Book value per share: latest equity ÷ shares outstanding near that date. Equity ≤ 0 is "n/m". */
export function computeBvps(f: TrimmedFacts): Bvps {
  const eq = pickEquity(f);
  if (!eq) return { ...missing("no_equity"), ...EMPTY_BVPS };
  const equityInfo = { equityTag: eq.tag, equityIncludesNci: eq.includesNci, equityEnd: eq.end };
  if (eq.value.lte(0)) return { ...missing("equity_not_meaningful"), ...EMPTY_BVPS, ...equityInfo };

  const dei = f.tags["dei:EntityCommonStockSharesOutstanding"] ?? [];
  const gaap = f.tags["us-gaap:CommonStockSharesOutstanding"] ?? [];
  const latestDei = dei.reduce<TrimmedFact | undefined>((m, x) => (!m || x.end > m.end ? x : m), undefined);
  let shares: { value: Dec; end: string; source: "dei" | "us-gaap" } | null = null;
  if (latestDei && new D(latestDei.val).gt(0) && Math.abs(daysBetween(eq.end, latestDei.end)) <= SHARES_MAX_DISTANCE_DAYS) {
    shares = { value: new D(latestDei.val), end: latestDei.end, source: "dei" };
  } else {
    const g = atEnd(gaap, eq.end);
    if (g && new D(g.val).gt(0)) shares = { value: new D(g.val), end: g.end, source: "us-gaap" };
  }
  if (!shares) {
    // Multi-class issuers publish no non-dimensional total in either tag: that is "none", not "stale".
    const reason = dei.length || gaap.length ? "shares_outstanding_stale" : "no_shares_outstanding";
    return { ...missing(reason), ...EMPTY_BVPS, ...equityInfo };
  }
  return { ...ok(fmt4(eq.value.div(shares.value))), ...equityInfo, sharesEnd: shares.end, sharesSource: shares.source };
}

export interface Valuation {
  peTtm: Metric;
  peAtInsiderPrice: Metric;
  pb: Metric;
}

function ratio(price: string | null, eps: TtmEps): Metric {
  if (price === null) return missing("no_price");
  if (eps.value === null) return missing(eps.reason!);
  const e = new D(eps.value);
  return e.lte(0) ? missing("eps_not_meaningful") : ok(fmtRatio4(new D(price).div(e)));
}

/** P/E at the close and at the insider's average price, and P/B at the close. */
export function computeValuation(i: { close: string | null; avgPrice: string | null; eps: TtmEps; bvps: Bvps }): Valuation {
  return {
    peTtm: ratio(i.close, i.eps),
    peAtInsiderPrice: ratio(i.avgPrice, i.eps),
    pb: i.close === null ? missing("no_price") : i.bvps.value === null ? missing(i.bvps.reason!) : ok(fmtRatio4(new D(i.close).div(i.bvps.value))),
  };
}
