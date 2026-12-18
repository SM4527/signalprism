import type Database from "better-sqlite3";
import { HOLDING_SQL } from "../sec/f13-parser.ts";

/**
 * Where every reader of 13F data gets its filings and rows: one definition of the investor's current 13F filings and
 * one of a holding. Older periods stay stored (B2) but no reader sees them through here.
 *
 * - **Holdings** are the `SH` rows without put/call (`holdingRows`). Put/call and PRN rows are stored and never counted.
 * - **Current filings** of an investor are the filings that make up its report for the current period (`latest13f.ts`): the
 *   newest `complete` or `no_previous` period with positions; each kept filer's base report plus its NEW HOLDINGS. The flag is
 *   `is_latest`, derived and recomputed with every refresh, so backfilling an older period never changes it.
 */

/** SQL for the ids of all current filings (use as `f.id IN (${CURRENT_13F_FILING_IDS_SQL})`): the only read definition. */
export const CURRENT_13F_FILING_IDS_SQL = "SELECT id FROM f13_filing WHERE is_latest = 1 AND applied = 1";

/** `HOLDING_SQL` on a table alias: `holdingRows("h")` gives `h.ssh_prn_type = 'SH' AND h.put_call IS NULL`. */
export function holdingRows(alias: string): string {
  return HOLDING_SQL.replace("ssh_prn_type", `${alias}.ssh_prn_type`).replace("put_call", `${alias}.put_call`);
}

export interface CurrentFiling {
  id: number;
  investorId: number;
  filerCik: string;
  period: string;
  filedAt: string;
  /** `NEW HOLDINGS` for an amendment that adds rows to its filer's base report (never the date shown as the holdings' filed date). */
  amendmentType: string | null;
  totalValueUsd: string | null;
}

/** Current filings of one investor, or of all investors; ordered by period, then filed date, then id. */
export function currentF13Filings(db: Database.Database, investorId?: number): CurrentFiling[] {
  return (
    db
      .prepare(
        `SELECT id, investor_id, filer_cik, period_of_report, filed_at, amendment_type, total_value_usd FROM f13_filing
         WHERE id IN (${CURRENT_13F_FILING_IDS_SQL}) ${investorId === undefined ? "" : "AND investor_id = ?"}
         ORDER BY period_of_report, filed_at, id`,
      )
      .all(...(investorId === undefined ? [] : [investorId])) as {
      id: number; investor_id: number; filer_cik: string; period_of_report: string; filed_at: string; amendment_type: string | null; total_value_usd: string | null;
    }[]
  ).map((r) => ({ id: r.id, investorId: r.investor_id, filerCik: r.filer_cik, period: r.period_of_report, filedAt: r.filed_at, amendmentType: r.amendment_type, totalValueUsd: r.total_value_usd }));
}

/** The investor's current period, or null when it has no applied 13F. */
export function currentF13Period(db: Database.Database, investorId: number): string | null {
  return currentF13Filings(db, investorId).at(-1)?.period ?? null;
}
