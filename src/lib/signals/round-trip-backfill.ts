import type Database from "better-sqlite3";
import { toLine, type LineRow } from "./reclassify.ts";
import { recomputeIssuer } from "./recompute.ts";
import { selectBuys, roundTripOf } from "./signal-builder.ts";

/** Bump the suffix when the detection rule changes, so the step runs again on stored data. */
const TASK = "round-trip-v1";

/**
 * One-time step for data stored before `round_trip` existed: recompute the flag and `sold_same_day_shares` of
 * every signal from its filing's stored lines, then recompute clusters and scores of the issuers where a flag
 * changed. Reads and writes the database only: no SEC request, and it never evaluates alert rules, sends a push or
 * writes `notification_log` (a signal that becomes a round trip is simply no longer a cluster member or scored up).
 * Returns the number of filings whose flag changed; later calls do nothing.
 */
export function backfillRoundTrips(db: Database.Database, today: string): number {
  if (db.prepare("SELECT 1 FROM maintenance_done WHERE name = ?").get(TASK)) return 0;
  const issuers = new Set<string>();
  let changed = 0;

  db.transaction(() => {
    const filings = db
      .prepare("SELECT DISTINCT f.id, f.issuer_cik FROM filing f JOIN signal s ON s.filing_id = f.id")
      .all() as { id: number; issuer_cik: string }[];
    const readLines = db.prepare("SELECT * FROM transaction_line WHERE filing_id = ? ORDER BY seq");
    const read = db.prepare("SELECT round_trip, sold_same_day_shares FROM signal WHERE filing_id = ? LIMIT 1");
    const update = db.prepare("UPDATE signal SET round_trip = ?, sold_same_day_shares = ? WHERE filing_id = ?");
    for (const f of filings) {
      const rows = readLines.all(f.id) as LineRow[];
      const picked = selectBuys(rows.map(toLine), rows.some((r) => r.plan_10b51 === 1));
      if (!picked) continue;
      const trip = roundTripOf(rows.map(toLine), picked.buys);
      const stored = read.get(f.id) as { round_trip: number; sold_same_day_shares: string };
      if (stored.round_trip === +trip.roundTrip && stored.sold_same_day_shares === trip.sold) continue;
      update.run(+trip.roundTrip, trip.sold, f.id);
      if (stored.round_trip !== +trip.roundTrip) {
        issuers.add(f.issuer_cik);
        changed++;
      }
    }
    for (const cik of issuers) recomputeIssuer(db, cik, today);
    db.prepare("INSERT INTO maintenance_done (name, done_at) VALUES (?, ?)").run(TASK, new Date().toISOString());
  })();
  return changed;
}
