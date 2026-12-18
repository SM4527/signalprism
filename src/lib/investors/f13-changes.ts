import Decimal from "decimal.js";
import type Database from "better-sqlite3";
import { isExcluded } from "./excluded.ts";
import { positionsFor, recomputeF13Positions, reportsFor } from "./f13-positions.ts";
import { evaluateF13Statuses, missingFilers, type CompletedVia } from "./f13-status.ts";
import { recomputeLatest13f } from "./latest13f.ts";
import { normalizeIssuerName } from "./issuer-name.ts";
import { nextQuarterEnd, previousQuarterEnd } from "./f13-deadline.ts";
import { affectedPeriods, queueF13Notifications, type NotifyContext } from "./f13-summary.ts";

/**
 * Quarter-over-quarter 13F changes (plan 6), materialized in `f13_change`.
 *
 * - `diffPositions` is the pure engine: positions of two adjacent quarters in, one row per position out. Kinds come from
 *   shares, never value. Splits (6.3) come from the filings' own implied prices; CUSIP changes (6.4) are paired.
 * - `recomputeF13Changes` is the DB wrapper: a period is diffed only against the previous calendar quarter, and only when
 *   that quarter is stored (never across a gap). Idempotent. It sends nothing and queues nothing.
 * - `issuer_cik` is a snapshot on `f13_position`, so everything that changes `cusip_map` or an exclusion calls
 *   `refreshF13ForCusip6` / `recomputeF13Changes` afterwards (plan 6.4, option b).
 * - Seams for B4: `DiffOptions.notReported` (cusips whose filer is missing: kind `not_reported`), and `amended` is left 0.
 */

export type ChangeKind = "new" | "added" | "trimmed" | "exited" | "unchanged" | "not_reported";

export interface PositionIn {
  cusip: string;
  issuerCik: string | null;
  name: string;
  shares: string;
  value: string;
  /** Percent of the investor's portfolio, 4 decimals (from `f13_position`). */
  pct: string;
}

export interface ChangeRow {
  cusip: string;
  previousCusip: string | null;
  kind: ChangeKind;
  sharesPrev: string | null;
  sharesNow: string | null;
  sharesChange: string | null;
  sharesChangePct: string | null;
  valuePrev: string | null;
  valueNow: string | null;
  pctPrev: string | null;
  pctNow: string | null;
  splitRatio: string | null;
  excluded: boolean;
  inSummary: boolean;
  note: string | null;
}

export interface DiffOptions {
  /** A filer's value units look off in this period: no split is detected, the diff is on shares only. */
  valueUnitsOff?: boolean;
  /** Cusips of the previous period whose filer is missing now (B4). An exited one of these becomes `not_reported`. */
  notReported?: ReadonlySet<string>;
  /** True when the issuer is excluded for this investor. */
  isExcluded?: (issuerCik: string) => boolean;
  /** Other followed investors' shares of the same position in both periods (split confirmation). */
  others?: (previousCusip: string, cusip: string) => { prev: string; now: string }[];
}

const SPLITS = [2, 3, 4, 5, 8, 10, 15, 20, 25, 50, 100];
const SPLIT_TOLERANCE = new Decimal("0.03");
const PRICE_LOW = new Decimal("0.6");
const PRICE_HIGH = new Decimal("1.67");
const UNCHANGED_UNDER_PCT = new Decimal("0.5");
const SUMMARY_PCT = new Decimal(10);
const SUMMARY_BOOK_PCT = new Decimal(5);

interface SplitRatio {
  /** The factor applied to the share count: 10 for a 10-for-1, 1/20 for a 1-for-20. */
  factor: Decimal;
  n: number;
  d: number;
  label: string;
}
const RATIOS: SplitRatio[] = SPLITS.flatMap((r) => [
  { factor: new Decimal(r), n: r, d: 1, label: `${r}-for-1` },
  { factor: new Decimal(1).div(r), n: 1, d: r, label: `1-for-${r}` },
]);

const within = (x: Decimal, target: Decimal, tol: Decimal) => x.div(target).minus(1).abs().lte(tol);
const price = (p: PositionIn) => new Decimal(p.value).div(p.shares);

/**
 * The price test alone (adjusted move within 0.6–1.67, unadjusted outside) picks the ratio whose adjusted price is closest
 * to the old one. `sharesMatch` is true when the share ratio is also within 3% of it (a split); false means the price
 * suggests a split but the share count moved by more (a split plus a real add or trim), which only earns a note.
 */
function detectSplit(prev: PositionIn, now: PositionIn): { ratio: SplitRatio; sharesMatch: boolean } | null {
  const sp = new Decimal(prev.shares);
  const sn = new Decimal(now.shares);
  if (sp.lte(0) || sn.lte(0)) return null;
  const pp = price(prev);
  const pn = price(now);
  if (pp.lte(0) || pn.lte(0)) return null;
  const s = sn.div(sp);
  const unadjusted = pn.div(pp);
  if (unadjusted.gte(PRICE_LOW) && unadjusted.lte(PRICE_HIGH)) return null;
  let best: { ratio: SplitRatio; sharesMatch: boolean; miss: Decimal } | null = null;
  for (const r of RATIOS) {
    const adjusted = pn.mul(r.factor).div(pp);
    if (adjusted.lt(PRICE_LOW) || adjusted.gt(PRICE_HIGH)) continue;
    const sharesMatch = within(s, r.factor, SPLIT_TOLERANCE);
    const miss = sharesMatch ? s.div(r.factor).minus(1).abs() : adjusted.ln().abs().plus(1); // a share match always beats a price-only one
    if (!best || (sharesMatch && !best.sharesMatch) || (sharesMatch === best.sharesMatch && miss.lt(best.miss))) best = { ratio: r, sharesMatch, miss };
  }
  return best ? { ratio: best.ratio, sharesMatch: best.sharesMatch } : null;
}

/** Confirmed when no other followed investor holds it in both periods, or one of them shows the same ratio. */
function confirmed(r: SplitRatio, others: { prev: string; now: string }[]): boolean {
  const usable = others.filter((o) => new Decimal(o.prev).gt(0) && new Decimal(o.now).gt(0));
  if (usable.length === 0) return true;
  return usable.some((o) => within(new Decimal(o.now).div(o.prev), r.factor, SPLIT_TOLERANCE));
}

const fmt = (d: Decimal) => d.toDecimalPlaces(4).toFixed();
const fmtPct = (d: Decimal) => d.toFixed(4);

function kindOf(pct: Decimal | null): "added" | "trimmed" | "unchanged" {
  if (pct === null || pct.abs().lt(UNCHANGED_UNDER_PCT)) return "unchanged";
  return pct.gt(0) ? "added" : "trimmed";
}

/** Pair each exited CUSIP with a new one of the same issuer: the same issuer CIK, else the same normalized name. Never guesses. */
function pairLeftovers(exited: PositionIn[], fresh: PositionIn[]): Map<string, PositionIn> {
  const pairs = new Map<string, PositionIn>(); // new cusip -> exited position
  const left = { e: new Set(exited), f: new Set(fresh) };
  const take = (a: PositionIn, b: PositionIn) => {
    pairs.set(b.cusip, a);
    left.e.delete(a);
    left.f.delete(b);
  };
  const groupBy = (xs: Iterable<PositionIn>, key: (p: PositionIn) => string | null) => {
    const m = new Map<string, PositionIn[]>();
    for (const x of xs) {
      const k = key(x);
      if (k) m.set(k, [...(m.get(k) ?? []), x]);
    }
    return m;
  };
  const byCik = (xs: Iterable<PositionIn>) => groupBy(xs, (p) => p.issuerCik);
  const eCik = byCik(left.e);
  const fCik = byCik(left.f);
  for (const [cik, es] of eCik) {
    const fs = fCik.get(cik);
    if (es.length === 1 && fs?.length === 1) take(es[0]!, fs[0]!);
  }
  const byName = (xs: Iterable<PositionIn>) => groupBy(xs, (p) => normalizeIssuerName(p.name) || null);
  const eName = byName(left.e);
  const fName = byName(left.f);
  for (const [name, es] of eName) {
    const fs = fName.get(name);
    if (es.length !== 1 || fs?.length !== 1) continue;
    const [a, b] = [es[0]!, fs[0]!];
    if (a.issuerCik && b.issuerCik && a.issuerCik !== b.issuerCik) continue; // two known, different issuers
    take(a, b);
  }
  return pairs;
}

/** Diff two adjacent quarters. Rows come back ordered by CUSIP. */
export function diffPositions(prev: PositionIn[], now: PositionIn[], opts: DiffOptions = {}): ChangeRow[] {
  const prevBy = new Map(prev.map((p) => [p.cusip, p]));
  const nowBy = new Map(now.map((p) => [p.cusip, p]));
  const exited = prev.filter((p) => !nowBy.has(p.cusip));
  const fresh = now.filter((p) => !prevBy.has(p.cusip));
  const pairs = pairLeftovers(exited, fresh);
  const paired = new Set([...pairs.values()].map((p) => p.cusip));
  const excludedFor = (cik: string | null) => !!cik && !!opts.isExcluded?.(cik);
  const rows: ChangeRow[] = [];

  const both = (before: PositionIn, after: PositionIn, previousCusip: string | null) => {
    const notes: string[] = [];
    if (previousCusip) notes.push("CUSIP changed");
    let splitRatio: string | null = null;
    let base = new Decimal(before.shares);
    const split = opts.valueUnitsOff ? null : detectSplit(before, after);
    if (split && !split.sharesMatch) {
      notes.push(`share count ×${new Decimal(after.shares).div(before.shares).toFixed(2)}; price suggests ${split.ratio.label} split; check`);
    } else if (split) {
      if (confirmed(split.ratio, opts.others?.(before.cusip, after.cusip) ?? [])) {
        splitRatio = split.ratio.label;
        base = base.mul(split.ratio.n).div(split.ratio.d);
      } else notes.push(`share count ×${split.ratio.n === 1 ? `1/${split.ratio.d}` : split.ratio.n} (possible split; check)`);
    }
    const change = new Decimal(after.shares).minus(base);
    const pct = base.gt(0) ? change.div(base).mul(100) : null;
    const kind = change.isZero() ? "unchanged" : kindOf(pct);
    const excluded = excludedFor(after.issuerCik ?? before.issuerCik);
    const big = pct !== null && pct.abs().gte(SUMMARY_PCT);
    const heavy = new Decimal(before.pct).gte(SUMMARY_BOOK_PCT) || new Decimal(after.pct).gte(SUMMARY_BOOK_PCT);
    rows.push({
      cusip: after.cusip, previousCusip, kind,
      sharesPrev: before.shares, sharesNow: after.shares, sharesChange: fmt(change), sharesChangePct: pct ? fmtPct(pct) : null,
      valuePrev: before.value, valueNow: after.value, pctPrev: before.pct, pctNow: after.pct,
      splitRatio, excluded, inSummary: !excluded && (kind === "added" || kind === "trimmed") && (big || heavy),
      note: notes.length ? notes.join("; ") : null,
    });
  };

  for (const p of now) {
    const before = prevBy.get(p.cusip);
    if (before) both(before, p, null);
    else if (pairs.has(p.cusip)) both(pairs.get(p.cusip)!, p, pairs.get(p.cusip)!.cusip);
    else {
      const excluded = excludedFor(p.issuerCik);
      rows.push({
        cusip: p.cusip, previousCusip: null, kind: "new", sharesPrev: null, sharesNow: p.shares, sharesChange: p.shares, sharesChangePct: null,
        valuePrev: null, valueNow: p.value, pctPrev: null, pctNow: p.pct, splitRatio: null, excluded, inSummary: !excluded, note: null,
      });
    }
  }
  for (const p of exited) {
    if (paired.has(p.cusip)) continue;
    const missing = opts.notReported?.has(p.cusip) ?? false;
    const excluded = excludedFor(p.issuerCik);
    rows.push({
      cusip: p.cusip, previousCusip: null, kind: missing ? "not_reported" : "exited", sharesPrev: p.shares, sharesNow: null,
      sharesChange: missing ? null : new Decimal(p.shares).neg().toFixed(), sharesChangePct: null,
      valuePrev: p.value, valueNow: null, pctPrev: p.pct, pctNow: null, splitRatio: null, excluded, inSummary: !excluded && !missing, note: null,
    });
  }
  return rows.sort((a, b) => a.cusip.localeCompare(b.cusip));
}

/**
 * Value-units sanity (plan 6.3): true when at least two positions are held in both periods and every one of them has an
 * implied price about 1000× higher (or lower) than before (a 500–2000× band). Shares and values of one filer's report.
 */
export function valueUnitsLookOff(
  prev: { cusip: string; shares: Decimal; value: Decimal }[],
  now: { cusip: string; shares: Decimal; value: Decimal }[],
): boolean {
  const prevBy = new Map(prev.map((p) => [p.cusip, p]));
  const ratios: Decimal[] = [];
  for (const n of now) {
    const p = prevBy.get(n.cusip);
    if (!p || p.shares.lte(0) || n.shares.lte(0) || p.value.lte(0) || n.value.lte(0)) continue;
    ratios.push(n.value.div(n.shares).div(p.value.div(p.shares)));
  }
  if (ratios.length < 2) return false;
  const up = ratios.every((r) => r.gte(500) && r.lte(2000));
  const down = ratios.every((r) => r.gte(new Decimal(1).div(2000)) && r.lte(new Decimal(1).div(500)));
  return up || down;
}

export { previousQuarterEnd, nextQuarterEnd };

interface PositionRow {
  cusip: string;
  issuer_cik: string | null;
  name_of_issuer: string;
  shares: string;
  value_usd: string;
  pct_of_portfolio: string;
}
const readPositions = (db: Database.Database, investorId: number, period: string): PositionIn[] =>
  (
    db
      .prepare("SELECT cusip, issuer_cik, name_of_issuer, shares, value_usd, pct_of_portfolio FROM f13_position WHERE investor_id = ? AND period = ? ORDER BY cusip")
      .all(investorId, period) as PositionRow[]
  ).map((r) => ({ cusip: r.cusip, issuerCik: r.issuer_cik, name: r.name_of_issuer, shares: r.shares, value: r.value_usd, pct: r.pct_of_portfolio }));

/** The accessions behind each position of a period (`sources_json`). */
function readPositionSources(db: Database.Database, investorId: number, period: string): { cusip: string; accessions: string[] }[] {
  return (db.prepare("SELECT cusip, sources_json FROM f13_position WHERE investor_id = ? AND period = ?").all(investorId, period) as { cusip: string; sources_json: string }[]).map((r) => {
    let accessions: string[] = [];
    try {
      const v = JSON.parse(r.sources_json) as { accessions?: unknown };
      if (Array.isArray(v.accessions)) accessions = v.accessions.filter((a): a is string => typeof a === "string");
    } catch {
      accessions = [];
    }
    return { cusip: r.cusip, accessions };
  });
}

interface Flag {
  kind: string;
  [k: string]: unknown;
}
const VALUE_UNITS = "value_units";

function setFlags(db: Database.Database, investorId: number, period: string, mine: Flag[]): void {
  const cur = db.prepare("SELECT flags_json FROM f13_period WHERE investor_id = ? AND period = ?").pluck().get(investorId, period) as string | null | undefined;
  if (cur === undefined) return; // no period row, nothing to flag
  let others: Flag[] = [];
  try {
    const v: unknown = cur ? JSON.parse(cur) : [];
    if (Array.isArray(v)) others = (v as Flag[]).filter((f) => f?.kind !== VALUE_UNITS);
  } catch {
    others = [];
  }
  const all = [...others, ...mine];
  const next = all.length ? JSON.stringify(all) : null;
  if (next !== cur) db.prepare("UPDATE f13_period SET flags_json = ? WHERE investor_id = ? AND period = ?").run(next, investorId, period);
}

/** Per filer present in both periods: does the value unit look off? One flag per filer. */
function valueUnitFlags(db: Database.Database, investorId: number, period: string, prevPeriod: string): Flag[] {
  const now = reportsFor(db, investorId, period).kept;
  const before = new Map(reportsFor(db, investorId, prevPeriod).kept.map((r) => [r.filerCik, r]));
  const label = db.prepare("SELECT label FROM investor_filer WHERE filer_cik = ?").pluck();
  const flags: Flag[] = [];
  for (const r of now) {
    const p = before.get(r.filerCik);
    if (!p) continue;
    if (valueUnitsLookOff(positionsFor(db, [p]), positionsFor(db, [r]))) {
      flags.push({ kind: VALUE_UNITS, filerCik: r.filerCik, label: (label.get(r.filerCik) as string | null) ?? r.filerCik, period, prevPeriod });
    }
  }
  return flags;
}

/**
 * Rebuild `f13_change` for one investor: every stored period, or `period` and the quarter after it (whose previous
 * quarter just changed). A period whose previous calendar quarter is not stored gets no rows (never diff across a gap).
 */
export function recomputeF13Changes(db: Database.Database, investorId: number, period?: string): void {
  db.transaction(() => {
    const stored = new Set(db.prepare("SELECT DISTINCT period FROM f13_position WHERE investor_id = ?").pluck().all(investorId) as string[]);
    const targets =
      period !== undefined
        ? [period, nextQuarterEnd(period)].filter((p): p is string => p !== null)
        : [...new Set([...stored, ...(db.prepare("SELECT DISTINCT period FROM f13_change WHERE investor_id = ?").pluck().all(investorId) as string[])])];
    const del = db.prepare("DELETE FROM f13_change WHERE investor_id = ? AND period = ?");
    const insert = db.prepare(
      `INSERT INTO f13_change (investor_id, period, cusip, prev_period, previous_cusip, kind, shares_prev, shares_now, shares_change, shares_change_pct,
         value_prev, value_now, pct_prev, pct_now, split_ratio, amended, excluded, in_summary, note)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)`,
    );
    const others = db.prepare(
      `SELECT a.shares AS prev, b.shares AS now FROM f13_position a
       JOIN f13_position b ON b.investor_id = a.investor_id AND b.period = ? AND b.cusip = ?
       JOIN investor i ON i.id = a.investor_id
       WHERE a.period = ? AND a.cusip = ? AND a.investor_id <> ? AND i.enabled = 1`,
    );
    const statusOf = db.prepare("SELECT status FROM f13_period WHERE investor_id = ? AND period = ?").pluck();
    const filerOf = db.prepare("SELECT filer_cik FROM f13_filing WHERE accession_no = ?").pluck();
    for (const t of targets) {
      del.run(investorId, t);
      const prevQ = previousQuarterEnd(t);
      const status = statusOf.get(investorId, t) as string | null | undefined;
      // Never diff across a gap; a `waiting` period has no diff yet (an expected filer has not filed); the first period has none.
      if (!stored.has(t) || !prevQ || !stored.has(prevQ) || status === "waiting" || status === "no_previous") {
        setFlags(db, investorId, t, []);
        continue;
      }
      const prevStatus = statusOf.get(investorId, prevQ) as string | null | undefined;
      // `filer_missing`: the missing filers' previous positions are "not reported", never "exited".
      let notReported: Set<string> | undefined;
      if (status === "filer_missing") {
        const missing = new Set(missingFilers(db, investorId, t));
        notReported = new Set(
          readPositionSources(db, investorId, prevQ)
            .filter((p) => p.accessions.length > 0 && p.accessions.every((a) => missing.has(filerOf.get(a) as string)))
            .map((p) => p.cusip),
        );
      }
      const prevIncomplete = prevStatus === "waiting" || prevStatus === "filer_missing";
      const flags = valueUnitFlags(db, investorId, t, prevQ);
      setFlags(db, investorId, t, flags);
      const rows = diffPositions(readPositions(db, investorId, prevQ), readPositions(db, investorId, t), {
        valueUnitsOff: flags.length > 0,
        notReported,
        isExcluded: (cik) => isExcluded(db, investorId, cik),
        others: (previousCusip, cusip) => others.all(t, cusip, prevQ, previousCusip, investorId) as { prev: string; now: string }[],
      });
      for (const r0 of rows) {
        const r = prevIncomplete ? { ...r0, note: [r0.note, "previous period incomplete (filer missing)"].filter(Boolean).join("; ") } : r0;
        insert.run(
          investorId, t, r.cusip, prevQ, r.previousCusip, r.kind, r.sharesPrev, r.sharesNow, r.sharesChange, r.sharesChangePct,
          r.valuePrev, r.valueNow, r.pctPrev, r.pctNow, r.splitRatio, +r.excluded, +r.inSummary, r.note,
        );
      }
    }
  })();
}

export interface RefreshOptions {
  /** How a period that becomes complete now is recorded (`completed_via`). Default `poll`. */
  via?: CompletedVia;
  /** The clock for statuses and flags. Default now. */
  now?: Date;
  /**
   * Opt in to 13F summaries and corrections (`f13-summary.ts`). Absent = nothing is queued: backfills, migrations, startup and the
   * daily tick never pass it. A pin, CUSIP or exclusion change passes trigger `refresh`, which may only correct a sent summary.
   */
  notify?: NotifyContext;
}

/**
 * The one entry point after an ingest, a filer edit or resolution, a backfill, a daily tick or a CUSIP/exclusion change:
 * positions, then statuses and flags (all periods, cheap), then changes (gated by status), then `is_latest`. Sends nothing; it
 * queues `held` 13F summaries/corrections only when the caller passes `opts.notify`.
 */
export function refreshF13(db: Database.Database, investorId: number, period?: string, opts: RefreshOptions = {}): void {
  db.transaction(() => {
    const now = opts.now ?? new Date();
    recomputeF13Positions(db, investorId, period);
    evaluateF13Statuses(db, investorId, now, opts.via ?? "poll");
    recomputeF13Changes(db, investorId, period);
    recomputeLatest13f(db, investorId);
    if (opts.notify) queueF13Notifications(db, investorId, opts.notify, now, period ? affectedPeriods(period) : undefined);
  })();
}

/** Every investor that has a stored 13F (the 0032 migration step and the daily tick). */
export function refreshAllF13(db: Database.Database, opts: RefreshOptions = {}): void {
  for (const id of db.prepare("SELECT DISTINCT investor_id FROM f13_filing").pluck().all() as number[]) refreshF13(db, id, undefined, opts);
}

/** After `cusip_map` changed for these 6-character CUSIPs: refresh every investor holding one (their `issuer_cik` snapshot is stale). */
export function refreshF13ForCusip6(db: Database.Database, cusip6s: string[]): void {
  const q = db.prepare("SELECT DISTINCT investor_id FROM f13_position WHERE cusip6 = ?").pluck();
  const ids = new Set<number>();
  for (const c of cusip6s) for (const id of q.all(c) as number[]) ids.add(id);
  for (const id of [...ids].sort((a, b) => a - b)) refreshF13(db, id, undefined, { via: "resolution" });
}
