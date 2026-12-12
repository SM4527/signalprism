import type Database from "better-sqlite3";

/**
 * The 13F filings that count as an investor's latest, in one place. An investor's latest period is the newest
 * `period_of_report` among the newest applied filing of each of its current filers; every filer whose newest filing is
 * at that period is latest (their holdings are summed by the readers). A filer whose newest filing is an older period is
 * not latest. Inside one filer: newest period, then newest `filed_at`, then highest id.
 */

/** SQL for the ids of all latest filings (use as `f.id IN (${LATEST_13F_IDS_SQL})`): the only read definition. */
export const LATEST_13F_IDS_SQL = "SELECT id FROM f13_filing WHERE is_latest = 1 AND applied = 1";

export interface LatestFiling {
  id: number;
  investorId: number;
  filerCik: string;
  period: string;
  filedAt: string;
  totalValueUsd: string | null;
}

/** Latest filings of one investor, or of all investors; ordered by period, then filed date, then id. */
export function latest13fFilings(db: Database.Database, investorId?: number): LatestFiling[] {
  return (
    db
      .prepare(
        `SELECT id, investor_id, filer_cik, period_of_report, filed_at, total_value_usd FROM f13_filing
         WHERE id IN (${LATEST_13F_IDS_SQL}) ${investorId === undefined ? "" : "AND investor_id = ?"}
         ORDER BY period_of_report, filed_at, id`,
      )
      .all(...(investorId === undefined ? [] : [investorId])) as {
      id: number; investor_id: number; filer_cik: string; period_of_report: string; filed_at: string; total_value_usd: string | null;
    }[]
  ).map((r) => ({ id: r.id, investorId: r.investor_id, filerCik: r.filer_cik, period: r.period_of_report, filedAt: r.filed_at, totalValueUsd: r.total_value_usd }));
}

/**
 * Set `is_latest` for one investor and drop the holdings of every filing that is not its filer's newest applied filing
 * (those rows stay; a filer removed later cannot strand the investor without holdings). Only the investor's current
 * filers (`investor_filer`) count. Idempotent. Returns the ids of the latest filings.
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
  const keep = [...best.values()].map((b) => b.id);
  const drop = db.prepare("DELETE FROM f13_holding WHERE f13_filing_id = ?");
  for (const r of db.prepare("SELECT id FROM f13_filing WHERE investor_id = ?").pluck().all(investorId) as number[]) {
    if (!keep.includes(r)) drop.run(r);
  }
  return latest;
}
