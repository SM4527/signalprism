import type Database from "better-sqlite3";
import type { F13Manager } from "../sec/f13-parser.ts";
import { padCik } from "./match.ts";

/**
 * A filer's report for one 13F period (plan 4.2, 5): the base report (the latest RESTATEMENT, else the original 13F-HR) plus
 * every NEW HOLDINGS amendment filed after that base. A RESTATEMENT replaces everything filed before it, earlier NEW HOLDINGS
 * included. A NEW HOLDINGS without a stored base adds to nothing (the filer has not been seen to file that period).
 * Only the investor's current filers count; notices (13F-NT) hold no positions and are handled by `f13-status.ts`.
 */

export interface FilingRef {
  id: number;
  accession: string;
}

export interface Report {
  filerCik: string;
  /** The base filing first, then the NEW HOLDINGS amendments in filing order. */
  filings: FilingRef[];
  /** CIKs and 13F file numbers of the managers whose holdings the base report says it includes. */
  includes: Set<string>;
  includeFileNumbers: Set<string>;
}

/** `other_managers_json` is `{ cover: F13Manager[], included: F13Manager[] }` (B4), or null. Anything else reads as empty. */
export function managersOf(json: string | null): { cover: F13Manager[]; included: F13Manager[] } {
  const empty = { cover: [] as F13Manager[], included: [] as F13Manager[] };
  if (!json) return empty;
  try {
    const v: unknown = JSON.parse(json);
    if (!v || typeof v !== "object" || Array.isArray(v)) return empty;
    const pick = (x: unknown): F13Manager[] =>
      Array.isArray(x)
        ? x.flatMap((m): F13Manager[] => {
            if (!m || typeof m !== "object") return [];
            const o = m as { name?: unknown; cik?: unknown; fileNumber?: unknown };
            return [{ name: typeof o.name === "string" ? o.name : "", cik: typeof o.cik === "string" ? padCik(o.cik) : null, fileNumber: typeof o.fileNumber === "string" ? o.fileNumber : null }];
          })
        : [];
    const o = v as { cover?: unknown; included?: unknown };
    return { cover: pick(o.cover), included: pick(o.included) };
  } catch {
    return empty;
  }
}

/** The investor's current filers' CIKs. */
export const currentFilers = (db: Database.Database, investorId: number): Set<string> =>
  new Set(db.prepare("SELECT filer_cik FROM investor_filer WHERE investor_id = ?").pluck().all(investorId) as string[]);

/** Per current filer: the 13F file numbers it has stated on its own filings. */
export function filerFileNumbers(db: Database.Database, investorId: number): Map<string, Set<string>> {
  const out = new Map<string, Set<string>>();
  const rows = db
    .prepare("SELECT DISTINCT filer_cik, form13f_file_number AS n FROM f13_filing WHERE investor_id = ? AND form13f_file_number IS NOT NULL")
    .all(investorId) as { filer_cik: string; n: string }[];
  for (const r of rows) (out.get(r.filer_cik) ?? out.set(r.filer_cik, new Set()).get(r.filer_cik)!).add(r.n);
  return out;
}

interface Row {
  id: number;
  accession_no: string;
  filer_cik: string;
  amendment_type: string | null;
  filed_at: string;
  other_managers_json: string | null;
}

/** One report per current filer that has a base report for the period. */
export function filerReports(db: Database.Database, investorId: number, period: string): Map<string, Report> {
  const current = currentFilers(db, investorId);
  const rows = db
    .prepare(
      `SELECT id, accession_no, filer_cik, amendment_type, filed_at, other_managers_json FROM f13_filing
       WHERE investor_id = ? AND period_of_report = ? AND applied = 1 AND report_type <> 'NOTICE' ORDER BY filed_at, id`,
    )
    .all(investorId, period) as Row[];
  const byFiler = new Map<string, Row[]>();
  for (const r of rows) if (current.has(r.filer_cik)) (byFiler.get(r.filer_cik) ?? byFiler.set(r.filer_cik, []).get(r.filer_cik)!).push(r);
  const out = new Map<string, Report>();
  for (const [cik, list] of byFiler) {
    const restatements = list.filter((r) => r.amendment_type === "RESTATEMENT");
    const originals = list.filter((r) => r.amendment_type === null);
    const base = restatements.at(-1) ?? originals.at(-1);
    if (!base) continue;
    const after = list.filter((r) => r.amendment_type === "NEW HOLDINGS" && (r.filed_at > base.filed_at || (r.filed_at === base.filed_at && r.id > base.id)));
    const included = managersOf(base.other_managers_json).included;
    out.set(cik, {
      filerCik: cik,
      filings: [base, ...after].map((r) => ({ id: r.id, accession: r.accession_no })),
      includes: new Set(included.flatMap((m) => (m.cik ? [m.cik] : []))),
      includeFileNumbers: new Set(included.flatMap((m) => (m.fileNumber ? [m.fileNumber] : []))),
    });
  }
  return out;
}

/** The reports that count for one period: one per current filer, minus any filer another kept report already includes. */
export function reportsFor(db: Database.Database, investorId: number, period: string): { kept: Report[]; combined: boolean } {
  const sorted = [...filerReports(db, investorId, period).values()].sort((a, b) => a.filerCik.localeCompare(b.filerCik));
  const numbers = filerFileNumbers(db, investorId);
  const covers = (o: Report, r: Report) => o.includes.has(r.filerCik) || [...(numbers.get(r.filerCik) ?? [])].some((n) => o.includeFileNumbers.has(n));
  const dropped = new Set<string>();
  for (const r of sorted) {
    if (sorted.some((o) => o !== r && !dropped.has(o.filerCik) && covers(o, r))) dropped.add(r.filerCik);
  }
  return { kept: sorted.filter((r) => !dropped.has(r.filerCik)), combined: dropped.size > 0 };
}

/**
 * Set `superseded_by` for the period: a holdings filing that is not part of its filer's report points at the base report
 * (a RESTATEMENT replaced it); the ones that are part of it are cleared. Idempotent.
 */
export function markSuperseded(db: Database.Database, investorId: number, period: string): void {
  const reports = filerReports(db, investorId, period);
  const inReport = new Set([...reports.values()].flatMap((r) => r.filings.map((f) => f.id)));
  const rows = db
    .prepare("SELECT id, filer_cik, superseded_by FROM f13_filing WHERE investor_id = ? AND period_of_report = ? AND applied = 1 AND report_type <> 'NOTICE'")
    .all(investorId, period) as { id: number; filer_cik: string; superseded_by: number | null }[];
  const set = db.prepare("UPDATE f13_filing SET superseded_by = ? WHERE id = ?");
  for (const r of rows) {
    const want = inReport.has(r.id) ? null : (reports.get(r.filer_cik)?.filings[0]?.id ?? null);
    if (want !== r.superseded_by) set.run(want, r.id);
  }
}

/**
 * The dates the page and the summary print for a period: `filedAt` = the newest base report (RESTATEMENT, else original) across
 * the investor's filers, `amendedAt` = the newest NEW HOLDINGS merged into a report; null when there is none. Reads only.
 */
export function reportDates(db: Database.Database, investorId: number, period: string): { filedAt: string | null; amendedAt: string | null } {
  const filed = db.prepare("SELECT filed_at FROM f13_filing WHERE id = ?").pluck();
  let filedAt: string | null = null;
  let amendedAt: string | null = null;
  for (const r of filerReports(db, investorId, period).values()) {
    r.filings.forEach((f, n) => {
      const d = (filed.get(f.id) as string | undefined)?.slice(0, 10);
      if (!d) return;
      if (n === 0) {
        if (!filedAt || d > filedAt) filedAt = d;
      } else if (!amendedAt || d > amendedAt) amendedAt = d;
    });
  }
  return { filedAt, amendedAt };
}
