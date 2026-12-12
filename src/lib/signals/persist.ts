import { toId } from "../store/rowid.ts";
import type Database from "better-sqlite3";
import type { Signal } from "./signal-builder.ts";

/** Insert one signal row per owner; returns the new signal ids in owner order. Score comes later. */
export function persistSignals(
  db: Database.Database,
  filingId: number,
  issuerCik: string,
  ownerIds: number[],
  signals: Signal[],
  historical: boolean,
  /** Per signal: the followed investor it belongs to (null: none) and the source it carries. */
  origin: { investorId: number | null; source: "watchlist" | "investor" }[] = signals.map(() => ({ investorId: null, source: "watchlist" })),
): number[] {
  const insert = db.prepare(
    `INSERT INTO signal
       (filing_id, owner_id, issuer_cik, txn_date, shares, value, avg_price, owned_before, pct_increase,
        new_position, lag_days, late, plan_suspected, plan_kind, non_common, indirect, footnotes_json, historical, round_trip, sold_same_day_shares, investor_id, source, security_class)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  return signals.map((s, i) =>
    toId(
      insert.run(
        filingId, ownerIds[i], issuerCik, s.txnDate, s.shares, s.value, s.avgPrice, s.ownedBefore,
        s.pctIncrease, +s.newPosition, s.lagDays, +s.late, +s.planSuspected, s.planKind, +s.nonCommon, +s.indirect,
        JSON.stringify(s.footnotes), +historical, +s.roundTrip, s.soldSameDayShares, origin[i].investorId, origin[i].source, s.securityClass,
      ).lastInsertRowid,
    ),
  );
}
