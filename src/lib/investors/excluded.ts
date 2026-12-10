import type Database from "better-sqlite3";

/**
 * True when `issuerCik` is on the investor's excluded list. The one place that answers this: the Form 4 rule uses
 * it now, the superinvestor badge will. An exclusion applies only to that investor. Excluded issuers are still
 * ingested and shown; they never alert and never give the badge.
 */
export function isExcluded(db: Database.Database, investorId: number, issuerCik: string): boolean {
  return !!db
    .prepare("SELECT 1 FROM investor_excluded_issuer WHERE investor_id = ? AND issuer_cik = ?")
    .get(investorId, issuerCik);
}
