import type Database from "better-sqlite3";

/**
 * `is_latest` is the stored flag behind the current filings (`f13-holdings.ts` is where readers get them). An investor's
 * latest period is the newest `period_of_report` among the newest applied filing of each of its current filers; every
 * filer whose newest filing is at that period is latest (their holdings are summed by the readers). A filer whose newest
 * filing is an older period is not latest. Inside one filer: newest period, then newest `filed_at`, then highest id.
 */

/**
 * Set `is_latest` for one investor. Nothing is deleted: every period's rows stay (B2), so backfilling an older period
 * never changes which filings are latest. Only the investor's current filers (`investor_filer`) count. Idempotent.
 * Returns the ids of the latest filings.
 */
export function recomputeLatest13f(db: Database.Database, investorId: number): number[] {
  const rows = db
    .prepare(
      `SELECT id, filer_cik, period_of_report AS period FROM f13_filing
       WHERE investor_id = ? AND applied = 1 ORDER BY period_of_report DESC, filed_at DESC, id DESC`,
    )
    .all(investorId) as { id: number; filer_cik: string; period: string }[];
  const current = new Set(db.prepare("SELECT filer_cik FROM investor_filer WHERE investor_id = ?").pluck().all(investorId) as string[]);
  const best = new Map<string, { id: number; period: string }>();
  for (const r of rows) if (!best.has(r.filer_cik)) best.set(r.filer_cik, { id: r.id, period: r.period });
  const counted = [...best].filter(([cik]) => current.has(cik)).map(([, b]) => b);
  const top = counted.reduce((a, b) => (b.period > a ? b.period : a), "");
  const latest = counted.filter((b) => b.period === top).map((b) => b.id);
  db.prepare("UPDATE f13_filing SET is_latest = 0 WHERE investor_id = ? AND is_latest = 1").run(investorId);
  const set = db.prepare("UPDATE f13_filing SET is_latest = 1 WHERE id = ?");
  for (const id of latest) set.run(id);
  return latest;
}
