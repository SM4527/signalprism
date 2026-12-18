import Decimal from "decimal.js";
import type Database from "better-sqlite3";
import { addDays } from "../signals/dates.ts";
import { isExcluded } from "./excluded.ts";
import { CURRENT_13F_FILING_IDS_SQL, holdingRows } from "./f13-holdings.ts";
import { chainLatest, loadChainStakes } from "./stake-chain.ts";

/** A 13F counts when its period ended no more than this many days before the signal's transaction date. */
export const SUPERINVESTOR_WINDOW_DAYS = 135;
/** An open 13D/13G stake counts from this percent of the class. */
export const SUPERINVESTOR_MIN_STAKE_PCT = "5";

export interface SuperinvestorBasis {
  investor: string;
  /** `13F 2026-03-31` or `13D 9.8%`. */
  basis: string[];
}

/**
 * Who earns an insider signal the +1 "Superinvestor-held": every enabled followed investor, for whom the issuer is not
 * excluded, that either held the issuer (by 6-character CUSIP) in its latest 13F whose period ended 0 to 135 days
 * before `txnDate`, or had an open 13D/13G stake (its last structured filing filed on or before `txnDate`, at least 5%).
 * Filed date, not event date, so a stake the market could not see yet does not count. Pure read; sorted by investor name.
 */
export function superinvestorBasis(db: Database.Database, issuerCik: string, txnDate: string): SuperinvestorBasis[] {
  const earliest = addDays(txnDate, -SUPERINVESTOR_WINDOW_DAYS);
  const found = new Map<number, SuperinvestorBasis>();
  const add = (id: number, investor: string, basis: string) => {
    const cur = found.get(id) ?? { investor, basis: [] };
    if (!cur.basis.includes(basis)) cur.basis.push(basis);
    found.set(id, cur);
  };

  const f13 = db
    .prepare(
      `SELECT DISTINCT i.id, i.display_name AS name, f.period_of_report AS period
       FROM f13_filing f
       JOIN investor i ON i.id = f.investor_id
       JOIN f13_holding h ON h.f13_filing_id = f.id
       JOIN cusip_map m ON m.cusip6 = h.cusip6
       WHERE f.id IN (${CURRENT_13F_FILING_IDS_SQL}) AND ${holdingRows("h")} AND i.enabled = 1 AND m.issuer_cik = ?
         AND f.period_of_report <= ? AND f.period_of_report >= ?`,
    )
    .all(issuerCik, txnDate, earliest) as { id: number; name: string; period: string }[];
  for (const r of f13) if (!isExcluded(db, r.id, issuerCik)) add(r.id, r.name, `13F ${r.period}`);

  // Open stake as of the transaction date: any of the investor's filers' latest filing (filed on or before it) is at least 5%.
  const holders = db
    .prepare("SELECT DISTINCT i.id, i.display_name AS name FROM stake_filing s JOIN investor i ON i.id = s.investor_id WHERE s.issuer_cik = ? AND i.enabled = 1")
    .all(issuerCik) as { id: number; name: string }[];
  for (const h of holders) {
    const top = chainLatest(loadChainStakes(db, h.id, issuerCik), txnDate)
      .map((s) => s.pct)
      .filter((p) => new Decimal(p).gte(SUPERINVESTOR_MIN_STAKE_PCT))
      .sort((a, b) => new Decimal(b).cmp(a))[0];
    if (top !== undefined && !isExcluded(db, h.id, issuerCik)) add(h.id, h.name, `13D/G ${new Decimal(top).toDecimalPlaces(1)}%`);
  }
  return [...found.values()].sort((a, b) => a.investor.localeCompare(b.investor));
}

/** `Pershing Square, 13F 2026-03-31; Icahn, 13D/G 9.8%`: the investors and bases for the score part label. */
export function basisText(basis: SuperinvestorBasis[]): string {
  return basis.map((b) => `${b.investor}, ${b.basis.join(" + ")}`).join("; ");
}

/**
 * Stamp the badge on new insider signals (`source = 'watchlist'` only), once, at creation. Later recomputes read the
 * stored value and never look at 13Fs again, so stored scores do not move. No basis stores nothing.
 */
export function stampSuperinvestor(db: Database.Database, signalIds: number[]): void {
  const get = db.prepare("SELECT issuer_cik, txn_date, source FROM signal WHERE id = ?");
  const set = db.prepare("UPDATE signal SET superinvestor_json = ? WHERE id = ?");
  for (const id of signalIds) {
    const s = get.get(id) as { issuer_cik: string; txn_date: string; source: string } | undefined;
    if (!s || s.source !== "watchlist") continue;
    const basis = superinvestorBasis(db, s.issuer_cik, s.txn_date);
    if (basis.length > 0) set.run(JSON.stringify(basis), id);
  }
}
