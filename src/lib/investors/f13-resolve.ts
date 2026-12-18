import type Database from "better-sqlite3";
import { FormError } from "../form-action.ts";
import { updateInvestor, type InvestorInput } from "./admin.ts";
import { refreshF13 } from "./f13-changes.ts";
import { notifyContext } from "./f13-summary.ts";

/**
 * Resolutions for the 13F filer flags (plan 7). Functions only; B5 adds the buttons. Each one writes, then refreshes the
 * investor (positions, statuses, changes, current period) with `completed_via = 'resolution'`. Each may queue the held quarter summary (or a correction) it completes (`f13-summary.ts`), never in mock mode.
 *
 * - `retireFiler`: the filer stays for 13D/13G and Form 4 polling but is no longer expected for 13F from `fromPeriod` on.
 * - `ignoreForPeriod`: a known late filer: not expected for that one period.
 * - `resolveAddedFiler`: call after a filer was added (`updateInvestor` already refreshes); its backfilled 13F may complete a
 *   period, and a notice that named it stops being "reported by an unfollowed manager".
 */

export class ResolveError extends Error {}

const QUARTER_END = /^\d{4}-(03-31|06-30|09-30|12-31)$/;

function target(db: Database.Database, slug: string, filerCik: string): { investorId: number } {
  const row = db
    .prepare("SELECT i.id FROM investor i JOIN investor_filer f ON f.investor_id = i.id WHERE i.slug = ? AND f.filer_cik = ?")
    .get(slug, filerCik) as { id: number } | undefined;
  if (!row) throw new ResolveError("unknown investor or filer");
  return { investorId: row.id };
}

export function retireFiler(db: Database.Database, slug: string, filerCik: string, fromPeriod: string, now: Date): void {
  if (!QUARTER_END.test(fromPeriod)) throw new ResolveError("period must be a quarter end");
  const { investorId } = target(db, slug, filerCik);
  db.transaction(() => {
    db.prepare("UPDATE investor_filer SET f13_retired_from = ? WHERE filer_cik = ?").run(fromPeriod, filerCik);
    db.prepare(
      "UPDATE f13_filer_issue SET resolved_at = ?, resolution = 'retired' WHERE investor_id = ? AND filer_cik = ? AND kind = '13f_missing' AND resolved_at IS NULL AND period >= ?",
    ).run(now.toISOString(), investorId, filerCik, fromPeriod);
    refreshF13(db, investorId, undefined, { via: "resolution", now, notify: notifyContext("resolution", { id: `retired:${filerCik}:${fromPeriod}` }) });
  })();
}

export function ignoreForPeriod(db: Database.Database, slug: string, filerCik: string, period: string, now: Date): void {
  if (!QUARTER_END.test(period)) throw new ResolveError("period must be a quarter end");
  const { investorId } = target(db, slug, filerCik);
  db.transaction(() => {
    const open = db.prepare("SELECT id FROM f13_filer_issue WHERE investor_id = ? AND filer_cik = ? AND period = ? AND kind = '13f_missing' AND resolved_at IS NULL").pluck().get(investorId, filerCik, period);
    if (open !== undefined) db.prepare("UPDATE f13_filer_issue SET resolved_at = ?, resolution = 'ignored' WHERE id = ?").run(now.toISOString(), open);
    else if (!db.prepare("SELECT 1 FROM f13_filer_issue WHERE investor_id = ? AND filer_cik = ? AND period = ? AND kind = '13f_missing' AND resolution = 'ignored'").get(investorId, filerCik, period)) {
      db.prepare("INSERT INTO f13_filer_issue (investor_id, filer_cik, period, kind, detail_json, detected_at, resolved_at, resolution) VALUES (?, ?, ?, '13f_missing', NULL, ?, ?, 'ignored')").run(
        investorId, filerCik, period, now.toISOString(), now.toISOString(),
      );
    }
    refreshF13(db, investorId, undefined, { via: "resolution", now, notify: notifyContext("resolution", { id: `ignored:${filerCik}:${period}` }) });
  })();
}

export function resolveAddedFiler(db: Database.Database, slug: string, now: Date): void {
  const row = db.prepare("SELECT id FROM investor WHERE slug = ?").get(slug) as { id: number } | undefined;
  if (!row) throw new ResolveError("unknown investor");
  refreshF13(db, row.id, undefined, { via: "resolution", now, notify: notifyContext("resolution") });
}

/**
 * Save the Edit form of an investor. When the save adds a filer that an open `reported_by_unfollowed` flag names (by CIK), the flag's
 * resolution runs right after (`resolveAddedFiler`): its backfilled 13F may complete a period. Nothing is appended without the user
 * reviewing the form (the flag's "Add filer" only prefills it). `resolved` says whether a flag was matched.
 */
export function saveInvestorEdit(db: Database.Database, input: InvestorInput, now: Date): { resolved: boolean } {
  const id = db.prepare("SELECT id FROM investor WHERE slug = ?").pluck().get(input.slug) as number | undefined;
  if (id === undefined) throw new FormError("unknown investor");
  const before = new Set(db.prepare("SELECT filer_cik FROM investor_filer WHERE investor_id = ?").pluck().all(id) as string[]);
  const named = new Set<string>();
  const flags = db.prepare("SELECT detail_json FROM f13_filer_issue WHERE investor_id = ? AND kind = 'reported_by_unfollowed' AND resolved_at IS NULL").pluck().all(id) as (string | null)[];
  for (const j of flags) {
    try {
      const d = j ? (JSON.parse(j) as { managers?: { cik?: unknown }[] }) : {};
      for (const m of d.managers ?? []) if (typeof m.cik === "string") named.add(m.cik);
    } catch { /* an unreadable flag names nobody */ }
  }
  updateInvestor(db, input);
  const matched = input.filers.some((f) => !before.has(f.cik) && named.has(f.cik));
  if (matched) resolveAddedFiler(db, input.slug, now);
  return { resolved: matched };
}
