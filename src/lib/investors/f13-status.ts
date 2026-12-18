import type Database from "better-sqlite3";
import { formatEt } from "../format.ts";
import { flagFrom, deadlineFor, previousQuarterEnd } from "./f13-deadline.ts";
import { currentFilers, filerFileNumbers, filerReports, managersOf } from "./f13-report.ts";

/**
 * Period statuses (plan 4.3) and filer flags (plan 7), written to `f13_period` and `f13_filer_issue`. Nothing here sends or
 * queues a notification.
 *
 * - **Expected filers** of period P = the investor's current filers that filed a holdings report or a 13F-NT for the previous
 *   quarter, minus those retired from a period <= P (`investor_filer.f13_retired_from`) and those ignored for P. A filer
 *   that first appears in P just adds positions.
 * - `no_previous`: the previous quarter is not stored (the first period on file, or a gap): nothing to expect, no diff.
 *   `complete`: every expected filer filed (holdings, a notice, or is included in a combined report). `waiting`: one has not,
 *   before `flagFrom(P)`. `filer_missing`: one has not, from `flagFrom(P)` on (inclusive, Eastern days).
 * - `diff_final` = complete AND the previous period is complete or no_previous: B5 sends a summary only for a final diff.
 * - `completed_at` / `completed_via` are set once, when the period first becomes complete or no_previous, and never again.
 * - Flags: `13f_missing` (an expected filer is missing after the grace) and `reported_by_unfollowed` (a notice names a manager
 *   that is not one of the investor's filers, matched by CIK, else 13F file number). They close themselves when the cause is gone.
 */

export type CompletedVia = "poll" | "backfill" | "migration" | "resolution";
export type PeriodStatus = "complete" | "waiting" | "filer_missing" | "no_previous";

/** The Eastern calendar day of an instant. */
export const etDay = (now: Date): string => formatEt(now.toISOString()).slice(0, 10);

interface FilerRow {
  filer_cik: string;
  label: string | null;
  f13_retired_from: string | null;
}

/** Filers that filed for the period: a holdings base report, a notice (13F-NT), or covered by a kept report that includes them. */
export function filedFor(db: Database.Database, investorId: number, period: string, filers?: Set<string>): Set<string> {
  const current = filers ?? currentFilers(db, investorId);
  const out = new Set<string>();
  const numbers = filerFileNumbers(db, investorId);
  const reports = filerReports(db, investorId, period);
  for (const r of reports.values()) {
    out.add(r.filerCik);
    for (const cik of current) {
      if (r.includes.has(cik) || [...(numbers.get(cik) ?? [])].some((n) => r.includeFileNumbers.has(n))) out.add(cik);
    }
  }
  const notices = db
    .prepare("SELECT DISTINCT filer_cik FROM f13_filing WHERE investor_id = ? AND period_of_report = ? AND report_type = 'NOTICE'")
    .pluck()
    .all(investorId, period) as string[];
  for (const cik of notices) if (current.has(cik)) out.add(cik);
  return out;
}

/** The expected filers of a stored period that have not filed for it (from the stored `expected_filers_json`). */
export function missingFilers(db: Database.Database, investorId: number, period: string): string[] {
  const json = db.prepare("SELECT expected_filers_json FROM f13_period WHERE investor_id = ? AND period = ?").pluck().get(investorId, period) as string | null | undefined;
  if (!json) return [];
  let expected: string[] = [];
  try {
    const v: unknown = JSON.parse(json);
    if (Array.isArray(v)) expected = v.filter((x): x is string => typeof x === "string");
  } catch {
    return [];
  }
  const filed = filedFor(db, investorId, period);
  return expected.filter((c) => !filed.has(c));
}

export interface EvaluateResult {
  periods: number;
  /** Periods whose status or finality changed. */
  changed: number;
}

/**
 * Evaluate every period of one investor (ascending, so a period's finality sees its predecessor), write statuses and flags.
 * Idempotent. `via` is recorded only for a period that becomes complete now.
 */
export function evaluateF13Statuses(db: Database.Database, investorId: number, now: Date, via: CompletedVia): EvaluateResult {
  return db.transaction((): EvaluateResult => {
    const today = etDay(now);
    const stamp = now.toISOString();
    const enabled = db.prepare("SELECT enabled FROM investor WHERE id = ?").pluck().get(investorId) === 1;
    const filers = db.prepare("SELECT filer_cik, label, f13_retired_from FROM investor_filer WHERE investor_id = ? ORDER BY filer_cik").all(investorId) as FilerRow[];
    const current = new Set(filers.map((f) => f.filer_cik));
    const label = new Map(filers.map((f) => [f.filer_cik, f.label ?? f.filer_cik]));
    const stored = new Set(
      (db.prepare("SELECT DISTINCT period_of_report FROM f13_filing WHERE investor_id = ? AND filer_cik IN (SELECT filer_cik FROM investor_filer WHERE investor_id = ?)").pluck().all(investorId, investorId) as string[]),
    );
    const ignored = new Set(
      (db.prepare("SELECT filer_cik, period FROM f13_filer_issue WHERE investor_id = ? AND kind = '13f_missing' AND resolution = 'ignored'").all(investorId) as { filer_cik: string; period: string }[]).map((r) => `${r.filer_cik}|${r.period}`),
    );
    const upsert = db.prepare(
      `INSERT INTO f13_period (investor_id, period, status, deadline, expected_filers_json, completed_at, completed_via, evaluated_on, diff_final, total_value_usd, version)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '0', 1)
       ON CONFLICT (investor_id, period) DO UPDATE SET status = excluded.status, deadline = excluded.deadline,
         expected_filers_json = excluded.expected_filers_json, evaluated_on = excluded.evaluated_on, diff_final = excluded.diff_final,
         completed_via = CASE WHEN f13_period.completed_at IS NULL THEN excluded.completed_via ELSE f13_period.completed_via END,
         completed_at = coalesce(f13_period.completed_at, excluded.completed_at)`,
    );
    const before = new Map(
      (db.prepare("SELECT period, status, diff_final FROM f13_period WHERE investor_id = ?").all(investorId) as { period: string; status: string | null; diff_final: number }[]).map((r) => [r.period, `${r.status}|${r.diff_final}`]),
    );
    const status = new Map<string, PeriodStatus>();
    const missingNow: { period: string; filer: string }[] = [];
    let changed = 0;
    for (const period of [...stored].sort()) {
      const prev = previousQuarterEnd(period);
      let st: PeriodStatus;
      let expected: string[] = [];
      if (!prev || !stored.has(prev)) st = "no_previous";
      else {
        const before13 = filedFor(db, investorId, prev, current);
        expected = filers
          .filter((f) => before13.has(f.filer_cik) && !(f.f13_retired_from !== null && f.f13_retired_from <= period) && !ignored.has(`${f.filer_cik}|${period}`))
          .map((f) => f.filer_cik);
        const filed = filedFor(db, investorId, period, current);
        const missing = expected.filter((c) => !filed.has(c));
        if (missing.length === 0) st = "complete";
        else if (today >= flagFrom(period)) {
          st = "filer_missing";
          for (const c of missing) missingNow.push({ period, filer: c });
        } else st = "waiting";
      }
      status.set(period, st);
      const prevSt = prev ? status.get(prev) : undefined;
      const final = st === "complete" && (prevSt === "complete" || prevSt === "no_previous");
      const done = st === "complete" || st === "no_previous";
      upsert.run(investorId, period, st, deadlineFor(period), JSON.stringify(expected), done ? stamp : null, done ? via : null, today, +final);
      if (before.get(period) !== `${st}|${+final}`) changed++;
    }

    // 13f_missing: open for each expected filer still missing; close what is no longer true (the filer filed, retired, ignored).
    const openMissing = db.prepare("SELECT id, period, filer_cik FROM f13_filer_issue WHERE investor_id = ? AND kind = '13f_missing' AND resolved_at IS NULL").all(investorId) as { id: number; period: string; filer_cik: string }[];
    const want = new Set(missingNow.map((m) => `${m.period}|${m.filer}`));
    const close = db.prepare("UPDATE f13_filer_issue SET resolved_at = ? WHERE id = ?");
    for (const o of openMissing) if (!want.has(`${o.period}|${o.filer_cik}`)) close.run(stamp, o.id);
    const insert = db.prepare(
      "INSERT OR IGNORE INTO f13_filer_issue (investor_id, filer_cik, period, kind, detail_json, detected_at) VALUES (?, ?, ?, ?, ?, ?)",
    );
    if (enabled) {
      for (const m of missingNow) {
        insert.run(investorId, m.filer, m.period, "13f_missing", JSON.stringify({ label: label.get(m.filer) ?? m.filer, deadline: deadlineFor(m.period), flaggedFrom: flagFrom(m.period) }), stamp);
      }
    }

    // reported_by_unfollowed: a notice names a manager that is not one of this investor's filers (CIK, else 13F file number).
    const numbers = filerFileNumbers(db, investorId);
    const known = new Set([...numbers.values()].flatMap((s) => [...s]));
    const notices = db
      .prepare("SELECT filer_cik, period_of_report AS period, other_managers_json FROM f13_filing WHERE investor_id = ? AND report_type = 'NOTICE' ORDER BY filed_at, id")
      .all(investorId) as { filer_cik: string; period: string; other_managers_json: string | null }[];
    const wantUnfollowed = new Map<string, { filer: string; period: string; managers: { name: string; cik: string | null; fileNumber: string | null }[] }>();
    for (const n of notices) {
      if (!current.has(n.filer_cik)) continue;
      const unfollowed = managersOf(n.other_managers_json).cover.filter((m) => !((m.cik && current.has(m.cik)) || (!m.cik && m.fileNumber && known.has(m.fileNumber))));
      const key = `${n.period}|${n.filer_cik}`;
      if (unfollowed.length > 0) wantUnfollowed.set(key, { filer: n.filer_cik, period: n.period, managers: unfollowed });
      else wantUnfollowed.delete(key);
    }
    const openUnfollowed = db.prepare("SELECT id, period, filer_cik FROM f13_filer_issue WHERE investor_id = ? AND kind = 'reported_by_unfollowed' AND resolved_at IS NULL").all(investorId) as { id: number; period: string; filer_cik: string }[];
    for (const o of openUnfollowed) {
      if (!wantUnfollowed.has(`${o.period}|${o.filer_cik}`)) db.prepare("UPDATE f13_filer_issue SET resolved_at = ?, resolution = 'added_filer' WHERE id = ?").run(stamp, o.id);
    }
    if (enabled) {
      for (const w of wantUnfollowed.values()) {
        insert.run(investorId, w.filer, w.period, "reported_by_unfollowed", JSON.stringify({ label: label.get(w.filer) ?? w.filer, managers: w.managers }), stamp);
      }
    }
    return { periods: status.size, changed };
  })();
}

/** Evaluate every investor that has a stored 13F. */
export function evaluateAllF13Statuses(db: Database.Database, now: Date, via: CompletedVia): EvaluateResult {
  const total = { periods: 0, changed: 0 };
  for (const id of db.prepare("SELECT DISTINCT investor_id FROM f13_filing").pluck().all() as number[]) {
    const r = evaluateF13Statuses(db, id, now, via);
    total.periods += r.periods;
    total.changed += r.changed;
  }
  return total;
}

/** True when some period has not been evaluated on this Eastern day (the daily tick's due check). */
export function f13StatusesDue(db: Database.Database, now: Date): boolean {
  return db.prepare("SELECT 1 FROM f13_period WHERE evaluated_on IS NULL OR evaluated_on < ? LIMIT 1").pluck().get(etDay(now)) !== undefined;
}
