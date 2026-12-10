import type Database from "better-sqlite3";
import { recomputeIssuer } from "../signals/recompute.ts";

/**
 * One direction only: when an issuer is on the watch list (`active = 1`), its signals that a followed investor made while
 * it was not become `source = 'watchlist'`; then the issuer is recomputed (clusters, scores, held-via). Leaving the list
 * changes nothing. No alert is evaluated here: those signals were already evaluated (or were historical) when they were
 * ingested, and ingest alone creates notifications. The enrichment sweep and the returns job see them as watch-list
 * signals from now on. Returns the issuer CIKs relabelled. Call inside the transaction that made the issuer active.
 */
export function relabelWatchedIssuers(db: Database.Database, today: string): string[] {
  const ciks = db
    .prepare(
      `SELECT DISTINCT s.issuer_cik FROM signal s JOIN company c ON c.cik = s.issuer_cik
       WHERE s.source = 'investor' AND c.active = 1 ORDER BY s.issuer_cik`,
    )
    .pluck()
    .all() as string[];
  for (const cik of ciks) {
    db.prepare("UPDATE signal SET source = 'watchlist' WHERE issuer_cik = ? AND source = 'investor'").run(cik);
    recomputeIssuer(db, cik, today);
  }
  return ciks;
}
