import type Database from "better-sqlite3";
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
