import type Database from "better-sqlite3";
import { formatEt } from "../format.ts";
import { deadlineFor, previousQuarterEnd } from "../investors/f13-deadline.ts";
import { currentPeriodFor } from "../investors/latest13f.ts";
import { filedFor } from "../investors/f13-status.ts";
import { statusLine } from "../f13-words.ts";
import { holdingRows, CURRENT_13F_FILING_IDS_SQL } from "../investors/f13-holdings.ts";
import { reportDates } from "../investors/f13-report.ts";
import { changeWeight } from "../investors/f13-summary.ts";
import { issuerRef } from "./investors.ts";

/**
 * Readers for the 13F quarter-over-quarter API (plan 11): one place that turns `f13_period` / `f13_change` into the shapes of
 * `/api/mcp/investor*`, `/api/mcp/investors`, `/api/mcp/ticker/*`, `/api/mcp/status` and the two changes endpoints. Public filing
 * data only; nothing here reads the portfolio (the issuer's `onWatchlist` / `heldVia` booleans come from `issuerRef`, as before).
 */

export const CHANGE_KINDS = ["new", "added", "trimmed", "exited", "unchanged", "not_reported"] as const;
export type ChangeKindName = (typeof CHANGE_KINDS)[number];
/** Items on the investor endpoint: the top N by absolute value change. */
export const ITEMS_LIMIT = 50;

export interface ChangeItemView {
  ticker: string | null;
  name: string;
  cusip: string;
  previousCusip: string | null;
  kind: string;
  sharesPrev: string | null;
  sharesNow: string | null;
  sharesChange: string | null;
  sharesChangePct: string | null;
  valueUsdPrev: string | null;
  valueUsdNow: string | null;
  pctOfPortfolioPrev: string | null;
  pctOfPortfolioNow: string | null;
  splitRatio: string | null;
  amended: boolean;
  excluded: boolean;
  note: string | null;
}

export interface Counts { new: number; added: number; trimmed: number; exited: number; unchanged: number; notReported: number }

export interface ChangesView {
  period: string;
  previousPeriod: string | null;
  final: boolean;
  counts: Counts;
  items: ChangeItemView[];
  itemsTotal: number;
  summarySentAt: string | null;
  correctedAt: string | null;
}

export interface F13PeriodView {
  period: string;
  previousPeriod: string | null;
  status: string;
  deadline: string | null;
  filers: { cik: string; label: string; state: string; accession: string | null }[];
}

interface PeriodRow { period: string; status: string | null; deadline: string | null; expected_filers_json: string | null; diff_final: number; summary_sent_at: string | null; corrected_at: string | null }

const periodRow = (db: Database.Database, investorId: number, period: string) =>
  db
    .prepare("SELECT period, status, deadline, expected_filers_json, diff_final, summary_sent_at, corrected_at FROM f13_period WHERE investor_id = ? AND period = ?")
    .get(investorId, period) as PeriodRow | undefined;

/** Every stored period of the investor, newest first. */
export const availablePeriods = (db: Database.Database, investorId: number): string[] =>
  db.prepare("SELECT period FROM f13_period WHERE investor_id = ? ORDER BY period DESC").pluck().all(investorId) as string[];

/** The newest stored period, whatever its status (so a partly filed quarter or a missing filer is visible). */
export const newestPeriod = (db: Database.Database, investorId: number): string | null => availablePeriods(db, investorId)[0] ?? null;

/** The newest quarter that has a stored diff (provisional under filer_missing, else complete); null when none. A waiting quarter has none. */
export const newestDiffPeriod = (db: Database.Database, investorId: number): string | null =>
  (db.prepare("SELECT max(period) FROM f13_change WHERE investor_id = ?").pluck().get(investorId) as string | null) ?? null;

/** The investor's current period (plan 4.3): the newest complete or no_previous one. */
export const currentPeriod = (db: Database.Database, investorId: number): string | null => currentPeriodFor(db, investorId);

const parseList = (json: string | null): string[] => {
  try {
    const v: unknown = json ? JSON.parse(json) : [];
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
  } catch {
    return [];
  }
};

/** Status, deadline and one state per filer for a stored period; null when the investor has no such period. */
export function f13PeriodView(db: Database.Database, investorId: number, period: string): F13PeriodView | null {
  const p = periodRow(db, investorId, period);
  if (!p) return null;
  const filers = db.prepare("SELECT filer_cik, label, f13_retired_from FROM investor_filer WHERE investor_id = ? ORDER BY filer_cik").all(investorId) as { filer_cik: string; label: string | null; f13_retired_from: string | null }[];
  const expected = new Set(parseList(p.expected_filers_json));
  const filed = filedFor(db, investorId, period);
  const ignored = new Set(
    db.prepare("SELECT filer_cik FROM f13_filer_issue WHERE investor_id = ? AND period = ? AND kind = '13f_missing' AND resolution = 'ignored'").pluck().all(investorId, period) as string[],
  );
  const own = db.prepare("SELECT accession_no, report_type FROM f13_filing WHERE investor_id = ? AND period_of_report = ? AND filer_cik = ? AND superseded_by IS NULL ORDER BY filed_at DESC, id DESC");
  const out: F13PeriodView["filers"] = [];
  for (const f of filers) {
    const label = f.label ?? f.filer_cik;
    const mine = own.all(investorId, period, f.filer_cik) as { accession_no: string; report_type: string }[];
    const holdings = mine.find((m) => m.report_type !== "NOTICE");
    const notice = mine.find((m) => m.report_type === "NOTICE");
    let state: string | null;
    if (f.f13_retired_from !== null && f.f13_retired_from <= period) state = "retired";
    else if (ignored.has(f.filer_cik)) state = "ignored";
    else if (holdings) state = "filed";
    else if (notice) state = "reported_elsewhere";
    else if (filed.has(f.filer_cik)) state = "filed"; // covered by another filer's combined report
    else if (expected.has(f.filer_cik)) state = p.status === "filer_missing" ? "missing" : "waiting";
    else state = null; // not expected and has not filed: nothing to say
    if (state) out.push({ cik: f.filer_cik, label, state, accession: (holdings ?? notice)?.accession_no ?? null });
  }
  return { period, previousPeriod: p.status === "no_previous" ? null : previousQuarterEnd(period), status: p.status ?? "waiting", deadline: p.deadline, filers: out };
}

const COUNT_KEY: Record<string, keyof Counts> = { new: "new", added: "added", trimmed: "trimmed", exited: "exited", unchanged: "unchanged", not_reported: "notReported" };

export function changeCounts(db: Database.Database, investorId: number, period: string, includeExcluded: boolean): Counts {
  const rows = db
    .prepare(`SELECT kind, count(*) AS n FROM f13_change WHERE investor_id = ? AND period = ? ${includeExcluded ? "" : "AND excluded = 0"} GROUP BY kind`)
    .all(investorId, period) as { kind: string; n: number }[];
  const out: Counts = { new: 0, added: 0, trimmed: 0, exited: 0, unchanged: 0, notReported: 0 };
  for (const r of rows) if (COUNT_KEY[r.kind]) out[COUNT_KEY[r.kind]] = r.n;
  return out;
}

interface ChangeRowDb {
  cusip: string; previous_cusip: string | null; kind: string; shares_prev: string | null; shares_now: string | null; shares_change: string | null;
  shares_change_pct: string | null; value_prev: string | null; value_now: string | null; pct_prev: string | null; pct_now: string | null;
  split_ratio: string | null; amended: number; excluded: number; note: string | null; name: string | null; issuer_cik: string | null;
}

/** Rows of one period's diff with the 13F name and issuer CIK, filtered, sorted by absolute value change (cusip breaks ties). */
export function changeItems(
  db: Database.Database,
  investorId: number,
  period: string,
  opts: { kinds?: readonly string[]; includeExcluded: boolean },
): ChangeItemView[] {
  const rows = (
    db
      .prepare(
        `SELECT c.cusip, c.previous_cusip, c.kind, c.shares_prev, c.shares_now, c.shares_change, c.shares_change_pct, c.value_prev, c.value_now,
                c.pct_prev, c.pct_now, c.split_ratio, c.amended, c.excluded, c.note,
                coalesce(a.name_of_issuer, b.name_of_issuer) AS name, coalesce(a.issuer_cik, b.issuer_cik) AS issuer_cik
         FROM f13_change c
         LEFT JOIN f13_position a ON a.investor_id = c.investor_id AND a.period = c.period AND a.cusip = c.cusip
         LEFT JOIN f13_position b ON b.investor_id = c.investor_id AND b.period = c.prev_period AND b.cusip = coalesce(c.previous_cusip, c.cusip)
         WHERE c.investor_id = ? AND c.period = ? ${opts.includeExcluded ? "" : "AND c.excluded = 0"}`,
      )
      .all(investorId, period) as ChangeRowDb[]
  ).filter((r) => !opts.kinds || opts.kinds.includes(r.kind));
  rows.sort((x, y) => changeWeight(y.kind, y.value_prev, y.value_now).cmp(changeWeight(x.kind, x.value_prev, x.value_now)) || x.cusip.localeCompare(y.cusip));
  return rows.map((r) => ({
    ticker: issuerRef(db, r.issuer_cik, r.name, r.cusip.slice(0, 6)).ticker,
    name: r.name ?? r.cusip,
    cusip: r.cusip,
    previousCusip: r.previous_cusip,
    kind: r.kind,
    sharesPrev: r.shares_prev,
    sharesNow: r.shares_now,
    sharesChange: r.shares_change,
    sharesChangePct: r.shares_change_pct,
    valueUsdPrev: r.value_prev,
    valueUsdNow: r.value_now,
    pctOfPortfolioPrev: r.pct_prev,
    pctOfPortfolioNow: r.pct_now,
    splitRatio: r.split_ratio,
    amended: r.amended === 1,
    excluded: r.excluded === 1,
    note: r.note,
  }));
}

/** Does the period have a stored diff (any f13_change row)? A quarter with an empty diff but a diff computed is not distinguishable, so rows decide. */
export const hasDiff = (db: Database.Database, investorId: number, period: string): boolean =>
  db.prepare("SELECT 1 FROM f13_change WHERE investor_id = ? AND period = ? LIMIT 1").get(investorId, period) !== undefined;

const stamp = (iso: string | null) => (iso ? formatEt(iso) : null);

/**
 * The diff of one period for `/api/mcp/investor/[slug]`: counts of every row, the top 50 items by absolute value change (all
 * kinds, excluded flagged). Null when the period has no diff (`no_previous`, `waiting`).
 */
export function changesView(db: Database.Database, investorId: number, period: string): ChangesView | null {
  const p = periodRow(db, investorId, period);
  if (!p || !hasDiff(db, investorId, period)) return null;
  const all = changeItems(db, investorId, period, { includeExcluded: true });
  const counts = changeCounts(db, investorId, period, true);
  return {
    period,
    previousPeriod: previousQuarterEnd(period),
    final: p.diff_final === 1,
    counts,
    items: all.slice(0, ITEMS_LIMIT),
    itemsTotal: all.length,
    summarySentAt: stamp(p.summary_sent_at),
    correctedAt: stamp(p.corrected_at),
  };
}

/** `latestChanges` on the investors list: the newest period that has a diff, counts only. */
export function latestChanges(db: Database.Database, investorId: number): { period: string; previousPeriod: string | null; final: boolean; counts: Counts } | null {
  const period = db.prepare("SELECT max(period) FROM f13_change WHERE investor_id = ?").pluck().get(investorId) as string | null;
  if (!period) return null;
  const p = periodRow(db, investorId, period);
  return { period, previousPeriod: previousQuarterEnd(period), final: p?.diff_final === 1, counts: changeCounts(db, investorId, period, true) };
}

/** Open filer flags, as one readable sentence each. */
export function filerIssues(db: Database.Database, investorId: number): { filerCik: string; label: string; period: string; kind: string; detail: string | null }[] {
  const rows = db
    .prepare("SELECT filer_cik, period, kind, detail_json FROM f13_filer_issue WHERE investor_id = ? AND resolved_at IS NULL ORDER BY period, filer_cik, kind")
    .all(investorId) as { filer_cik: string; period: string; kind: string; detail_json: string | null }[];
  return rows.map((r) => {
    let d: { label?: string; managers?: { name?: string }[] } = {};
    try {
      d = r.detail_json ? (JSON.parse(r.detail_json) as typeof d) : {};
    } catch {
      d = {};
    }
    const label = d.label ?? r.filer_cik;
    const detail =
      r.kind === "13f_missing"
        ? `13F missing from ${label} for ${r.period}: check for a new filer`
        : r.kind === "reported_by_unfollowed"
          ? `holdings reported by ${(d.managers ?? []).map((m) => m.name ?? "an unnamed manager").join(", ") || "another manager"}, not followed: add as filer?`
          : null;
    return { filerCik: r.filer_cik, label, period: r.period, kind: r.kind, detail };
  });
}

/** The change of one issuer in the investor's current period, for the Big investors card. Null when there is none. */
export function issuerChange(db: Database.Database, investorId: number, issuerCik: string): { period: string; previousPeriod: string | null; kind: string; sharesChange: string | null; sharesChangePct: string | null; splitRatio: string | null } | null {
  const period = currentPeriod(db, investorId);
  if (!period) return null;
  const r = db
    .prepare(
      `SELECT c.kind, c.shares_change, c.shares_change_pct, c.split_ratio, c.prev_period FROM f13_change c
       JOIN f13_position a ON a.investor_id = c.investor_id AND a.period = c.period AND a.cusip = c.cusip
       WHERE c.investor_id = ? AND c.period = ? AND a.issuer_cik = ? ORDER BY c.cusip LIMIT 1`,
    )
    .get(investorId, period, issuerCik) as { kind: string; shares_change: string | null; shares_change_pct: string | null; split_ratio: string | null; prev_period: string | null } | undefined;
  return r ? { period, previousPeriod: r.prev_period, kind: r.kind, sharesChange: r.shares_change, sharesChangePct: r.shares_change_pct, splitRatio: r.split_ratio } : null;
}

/**
 * Wave for `/api/mcp/status`: the newest quarter that has ended by `today`, when its deadline falls in the last 120 days or is still
 * ahead (else null). Counts are over enabled investors that follow 13F filings: `waiting` includes one with nothing stored for it yet.
 */
export function f13Wave(db: Database.Database, today: string): { wavePeriod: string; deadline: string; complete: number; waiting: number; filersMissing: number } | null {
  const y = Number(today.slice(0, 4));
  const period = [`${y}-12-31`, `${y}-09-30`, `${y}-06-30`, `${y}-03-31`, `${y - 1}-12-31`].find((q) => q <= today);
  if (!period) return null;
  const deadline = deadlineFor(period);
  const cutoff = new Date(Date.parse(`${today}T00:00:00Z`) - 120 * 86_400_000).toISOString().slice(0, 10);
  if (deadline < cutoff) return null;
  const tracked = db.prepare("SELECT count(DISTINCT f.investor_id) FROM f13_filing f JOIN investor i ON i.id = f.investor_id WHERE i.enabled = 1").pluck().get() as number;
  const n = (statuses: string[]) =>
    db
      .prepare(`SELECT count(*) FROM f13_period p JOIN investor i ON i.id = p.investor_id WHERE i.enabled = 1 AND p.period = ? AND p.status IN (${statuses.map(() => "?").join(",")})`)
      .pluck()
      .get(period, ...statuses) as number;
  const complete = n(["complete", "no_previous"]);
  const filersMissing = n(["filer_missing"]);
  return { wavePeriod: period, deadline, complete, waiting: Math.max(0, tracked - complete - filersMissing), filersMissing };
}


// ---------------------------------------------------------------------------------------------------------------------
// Screens (B5b): the Investor page, the Investors list and Status read these; the API builders read the functions above.

/** Periods with a stored diff, newest first (the Investor page's period picker). */
export const periodsWithDiff = (db: Database.Database, investorId: number): string[] =>
  db.prepare("SELECT DISTINCT period FROM f13_change WHERE investor_id = ? ORDER BY period DESC").pluck().all(investorId) as string[];

/** The page's filter: one kind, or `all`. Anything else (or a kind the diff does not have) reads as `all`. */
export const chipOf = (v: unknown): ChangeKindName | "all" => (typeof v === "string" && (CHANGE_KINDS as readonly string[]).includes(v) ? (v as ChangeKindName) : "all");

const KIND_COUNT: Record<ChangeKindName, keyof Counts> = { new: "new", added: "added", trimmed: "trimmed", exited: "exited", unchanged: "unchanged", not_reported: "notReported" };

export interface PageChanges {
  period: string;
  previousPeriod: string | null;
  final: boolean;
  /** The period's status line: complete / waiting / filer_missing / no_previous, with the filers that explain it. */
  view: F13PeriodView;
  counts: Counts;
  chip: ChangeKindName | "all";
  items: ChangeItemView[];
  /** Rows matching the chip (the table shows at most `ITEMS_LIMIT`). */
  matching: number;
  periods: string[];
  summarySentAt: string | null;
  correctedAt: string | null;
  /** Filers whose later-quarter values look reported in thousands: the diff is on shares only (no split detection). */
  valueUnitsFlags: { label: string }[];
  /** Date of the newest NEW HOLDINGS merged into this period, or null. */
  amendedAt: string | null;
}

/**
 * Everything the "Changes in Q3 vs Q2" card shows. `period` defaults to the newest period that has a diff, the same quarter as the
 * API's `changes`; an unknown or diff-less `period` falls back to it. Null when the investor has no diff at all.
 */
export function pageChanges(db: Database.Database, investorId: number, period: unknown, chip: unknown): PageChanges | null {
  const periods = periodsWithDiff(db, investorId);
  if (periods.length === 0) return null;
  const p = typeof period === "string" && periods.includes(period) ? period : periods[0];
  const view = f13PeriodView(db, investorId, p);
  const row = periodRow(db, investorId, p);
  if (!view || !row) return null;
  const counts = changeCounts(db, investorId, p, true);
  const kind = chipOf(chip);
  const all = changeItems(db, investorId, p, { includeExcluded: true, kinds: kind === "all" ? undefined : [kind] });
  const flags = db.prepare("SELECT flags_json FROM f13_period WHERE investor_id = ? AND period = ?").pluck().get(investorId, p) as string | null;
  let valueUnitsFlags: { label: string }[] = [];
  try {
    const v: unknown = flags ? JSON.parse(flags) : [];
    if (Array.isArray(v)) valueUnitsFlags = (v as { kind?: string; label?: string }[]).filter((f) => f?.kind === "value_units").map((f) => ({ label: f.label ?? "a filer" }));
  } catch { /* unreadable flags: none shown */ }
  return {
    period: p,
    previousPeriod: view.previousPeriod,
    final: row.diff_final === 1,
    view,
    counts,
    chip: kind,
    items: all.slice(0, ITEMS_LIMIT),
    matching: all.length,
    periods,
    summarySentAt: stamp(row.summary_sent_at),
    correctedAt: stamp(row.corrected_at),
    valueUnitsFlags,
    amendedAt: reportDates(db, investorId, p).amendedAt,
  };
}

/** The count of a chip (the chip `all` counts every row). */
export const chipCount = (counts: Counts, chip: ChangeKindName | "all"): number =>
  chip === "all" ? Object.values(counts).reduce((a, b) => a + b, 0) : counts[KIND_COUNT[chip]];

export interface OptionRow { name: string; cusip: string; title: string | null; putCall: string | null; prnType: string; shares: string; valueUsd: string }

/** Rows of the investor's current 13F that are not holdings (put/call and PRN): stored, shown on the Investor page, never counted. */
export function optionRows(db: Database.Database, investorId: number, limit = 100): OptionRow[] {
  return (
    db
      .prepare(
        `SELECT h.name_of_issuer, h.cusip, h.title_of_class, h.put_call, h.ssh_prn_type, h.shares, h.value_usd FROM f13_holding h
         WHERE h.f13_filing_id IN (${CURRENT_13F_FILING_IDS_SQL}) AND h.f13_filing_id IN (SELECT id FROM f13_filing WHERE investor_id = ?)
           AND NOT (${holdingRows("h")}) ORDER BY CAST(h.value_usd AS REAL) DESC, h.id LIMIT ?`,
      )
      .all(investorId, limit) as { name_of_issuer: string; cusip: string; title_of_class: string | null; put_call: string | null; ssh_prn_type: string; shares: string; value_usd: string }[]
  ).map((r) => ({ name: r.name_of_issuer, cusip: r.cusip, title: r.title_of_class, putCall: r.put_call, prnType: r.ssh_prn_type, shares: r.shares, valueUsd: r.value_usd }));
}

/** `parse_warning` of the investor's stored 13F filings (newest first); the Investor page lists the ones of the current period. */
export function f13ParseWarnings(db: Database.Database, investorId?: number, limit = 20): { investor: string; accession: string; period: string; filedAt: string; warning: string }[] {
  return (
    db
      .prepare(
        `SELECT i.display_name AS investor, f.accession_no, f.period_of_report, f.filed_at, f.parse_warning FROM f13_filing f JOIN investor i ON i.id = f.investor_id
         WHERE f.parse_warning IS NOT NULL ${investorId === undefined ? "" : "AND f.investor_id = ?"} ORDER BY f.filed_at DESC, f.id DESC LIMIT ?`,
      )
      .all(...(investorId === undefined ? [limit] : [investorId, limit])) as { investor: string; accession_no: string; period_of_report: string; filed_at: string; parse_warning: string }[]
  ).map((r) => ({ investor: r.investor, accession: r.accession_no, period: r.period_of_report, filedAt: r.filed_at.slice(0, 10), warning: r.parse_warning }));
}

export interface OpenFlag {
  id: number;
  filerCik: string;
  label: string;
  period: string;
  kind: "13f_missing" | "reported_by_unfollowed";
  sentence: string;
  /** The managers a notice named that are not followed (reported_by_unfollowed): what the Add filer prefill uses. */
  managers: { name: string; cik: string | null; fileNumber: string | null }[];
}

/** Open filer flags with what the buttons need (the same sentences as the API's `filerIssues`). */
export function openFlags(db: Database.Database, investorId: number): OpenFlag[] {
  const sentences = filerIssues(db, investorId);
  const rows = db
    .prepare("SELECT id, filer_cik, period, kind, detail_json FROM f13_filer_issue WHERE investor_id = ? AND resolved_at IS NULL ORDER BY period, filer_cik, kind")
    .all(investorId) as { id: number; filer_cik: string; period: string; kind: OpenFlag["kind"]; detail_json: string | null }[];
  return rows.map((r, n) => {
    let d: { label?: string; managers?: { name?: unknown; cik?: unknown; fileNumber?: unknown }[] } = {};
    try {
      d = r.detail_json ? (JSON.parse(r.detail_json) as typeof d) : {};
    } catch { d = {}; }
    const managers = (d.managers ?? []).map((m) => ({
      name: typeof m.name === "string" ? m.name : "",
      cik: typeof m.cik === "string" ? m.cik : null,
      fileNumber: typeof m.fileNumber === "string" ? m.fileNumber : null,
    }));
    return { id: r.id, filerCik: r.filer_cik, label: d.label ?? r.filer_cik, period: r.period, kind: r.kind, sentence: sentences[n]?.detail ?? "", managers };
  });
}

/** One line of the Edit form's filers box for a named manager: the CIK (or a reminder to find it) and the manager's name. */
export const filerLineFor = (m: { name: string; cik: string | null; fileNumber: string | null }): string =>
  `${m.cik ?? "(10-digit CIK needed)"} ${m.name || "Unnamed manager"}${m.cik || !m.fileNumber ? "" : ` (13F file no. ${m.fileNumber})`}`.trim();

/** The change of one issuer per followed investor (by slug), for the Big investors card: the same `issuerChange` the API's `change` uses. */
export function issuerChangesBySlug(db: Database.Database, slugs: string[], issuerCik: string): Record<string, NonNullable<ReturnType<typeof issuerChange>> | null> {
  const idOf = db.prepare("SELECT id FROM investor WHERE slug = ?").pluck();
  return Object.fromEntries(slugs.map((s) => {
    const id = idOf.get(s) as number | undefined;
    return [s, id === undefined ? null : issuerChange(db, id, issuerCik)];
  }));
}

export interface WaveRow {
  slug: string;
  investor: string;
  /** complete / waiting / filer_missing, with `filed` of `expected` filers for waiting. */
  state: "complete" | "waiting" | "filer_missing";
  text: string;
}

/** One row per enabled investor that follows 13F filings, for the Status "13F wave" panel: how far the wave quarter is. */
export function waveRows(db: Database.Database, wavePeriod: string): WaveRow[] {
  const investors = db
    .prepare("SELECT i.id, i.slug, i.display_name FROM investor i WHERE i.enabled = 1 AND EXISTS (SELECT 1 FROM f13_filing f WHERE f.investor_id = i.id) ORDER BY i.display_name")
    .all() as { id: number; slug: string; display_name: string }[];
  return investors.map((i) => {
    const v = f13PeriodView(db, i.id, wavePeriod);
    if (v && (v.status === "complete" || v.status === "no_previous")) return { slug: i.slug, investor: i.display_name, state: "complete", text: statusLine(v) };
    if (v && v.status === "filer_missing") return { slug: i.slug, investor: i.display_name, state: "filer_missing", text: statusLine(v) };
    const expected = (v?.filers ?? []).filter((f) => !["retired", "ignored"].includes(f.state));
    const filed = expected.filter((f) => ["filed", "reported_elsewhere"].includes(f.state)).length;
    return { slug: i.slug, investor: i.display_name, state: "waiting", text: expected.length ? `waiting: ${filed} of ${expected.length} filers filed` : "waiting: nothing filed yet" };
  });
}

/** Open filer flags over all enabled investors (the Status panel's count). */
export const openFlagCount = (db: Database.Database): number =>
  db.prepare("SELECT count(*) FROM f13_filer_issue f JOIN investor i ON i.id = f.investor_id WHERE f.resolved_at IS NULL AND i.enabled = 1").pluck().get() as number;
