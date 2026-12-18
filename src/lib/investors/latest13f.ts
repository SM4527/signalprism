import type Database from "better-sqlite3";
import { reportsFor } from "./f13-report.ts";

/**
 * `is_latest` is the stored flag behind the current filings (`f13-holdings.ts` is where readers get them). Since B4 it is
 * derived: 1 for every filing that contributes to the investor's **current period** report (the base report of each kept
 * filer plus the NEW HOLDINGS filed after it), 0 for everything else.
 *
 * The current period is the newest period whose status is `complete` or `no_previous` and that holds positions (a period
 * with only notices has nothing to show). A `waiting` or `filer_missing` period is never current, so the investor keeps
 * showing its last complete period until the flag is resolved.
 */

/** The investor's current period, or null when no period qualifies. A period never evaluated (status NULL) qualifies. */
export function currentPeriodFor(db: Database.Database, investorId: number): string | null {
  return (
    (db
      .prepare(
        `SELECT p.period FROM f13_period p
         WHERE p.investor_id = ? AND (p.status IS NULL OR p.status IN ('complete', 'no_previous'))
           AND EXISTS (SELECT 1 FROM f13_position x WHERE x.investor_id = p.investor_id AND x.period = p.period)
         ORDER BY p.period DESC LIMIT 1`,
      )
      .pluck()
      .get(investorId) as string | undefined) ?? null
  );
}

/** Set `is_latest` for one investor from its current period. Nothing is deleted. Idempotent. Returns the ids of the latest filings. */
export function recomputeLatest13f(db: Database.Database, investorId: number): number[] {
  const period = currentPeriodFor(db, investorId);
  const latest = period === null ? [] : reportsFor(db, investorId, period).kept.flatMap((r) => r.filings.map((f) => f.id));
  db.prepare("UPDATE f13_filing SET is_latest = 0 WHERE investor_id = ? AND is_latest = 1").run(investorId);
  const set = db.prepare("UPDATE f13_filing SET is_latest = 1 WHERE id = ?");
  for (const id of latest) set.run(id);
  return latest;
}
