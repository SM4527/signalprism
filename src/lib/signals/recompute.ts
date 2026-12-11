import type Database from "better-sqlite3";
import { detectClusters, saveClusters } from "./clusters.ts";
import { monthsBefore } from "./dates.ts";
import { syncHeldVia } from "./held.ts";
import { countsAsEarlierBuy } from "./plan.ts";
import { isLive, loadIssuerRows, personKey, type SignalRow } from "./issuer-rows.ts";
import { basisText, type SuperinvestorBasis } from "../investors/superinvestor.ts";
import { scoreSignal } from "./score.ts";
import { recomputeSupersession } from "./supersede.ts";

export const RESCORE_MONTHS = 13;
const FIRST_BUY_MONTHS = 12;

/**
 * True when this person has no other live signal at the issuer in the 12 months before this one.
 * A plan buy never earns the points. A 10b5-1 buy still counts as an earlier buy for later signals;
 * ESPP, DRIP and 401(k) buys do not (they are not the person's decision), so a monthly ESPP buyer's
 * first discretionary buy still earns them.
 */
function isFirstBuy(r: SignalRow, live: SignalRow[]): boolean {
  if (r.plan_kind || r.round_trip) return false;
  const from = monthsBefore(r.txn_date, FIRST_BUY_MONTHS);
  const me = personKey(r);
  return !live.some(
    (o) => o.id !== r.id && personKey(o) === me && countsAsEarlierBuy(o.plan_kind) && !o.round_trip && o.txn_date >= from && o.txn_date < r.txn_date,
  );
}

/**
 * Recompute one issuer from scratch: amendments, clusters, then scores for live signals whose txn_date is
 * within 13 months of `anchorDate`. Nothing is incremental, so ingest order cannot change the result.
 * Returns, per amending signal id, the signal it replaced.
 */
export function recomputeIssuer(db: Database.Database, issuerCik: string, anchorDate: string) {
  syncHeldVia(db, issuerCik);
  const rows = loadIssuerRows(db, issuerCik);
  const replaced = recomputeSupersession(db, issuerCik, rows);
  const clusters = detectClusters(rows);
  saveClusters(db, issuerCik, clusters);

  const inCluster = new Set(clusters.flatMap((c) => c.members.map((m) => m.id)));
  const live = rows.filter(isLive);
  const from = monthsBefore(anchorDate, RESCORE_MONTHS);
  const update = db.prepare("UPDATE signal SET score = ?, score_parts_json = ? WHERE id = ?");
  for (const r of rows.filter((r) => !isLive(r))) update.run(0, null, r.id);
  for (const r of live.filter((r) => r.txn_date >= from)) {
    const { score, parts } = scoreSignal({
      role: r.role,
      value: r.value,
      pctIncrease: r.pct_increase,
      newPosition: !!r.new_position,
      late: !!r.late,
      planSuspected: !!r.plan_suspected,
      heldVia: r.held_via,
      inCluster: inCluster.has(r.id),
      firstBuy: isFirstBuy(r, live),
      roundTrip: !!r.round_trip,
      superinvestor: r.superinvestor_json ? basisText(JSON.parse(r.superinvestor_json) as SuperinvestorBasis[]) : null,
    });
    update.run(score, JSON.stringify(parts), r.id);
  }
  return { replaced, rows };
}
