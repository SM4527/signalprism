import Decimal from "decimal.js";
import type Database from "better-sqlite3";
import { addDays } from "../signals/dates.ts";
import { isExcluded } from "./excluded.ts";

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
       WHERE f.is_latest = 1 AND f.applied = 1 AND i.enabled = 1 AND m.issuer_cik = ?
         AND f.period_of_report <= ? AND f.period_of_report >= ?`,
    )
    .all(issuerCik, txnDate, earliest) as { id: number; name: string; period: string }[];
  for (const r of f13) if (!isExcluded(db, r.id, issuerCik)) add(r.id, r.name, `13F ${r.period}`);

  const stakes = db
    .prepare(
      `SELECT i.id, i.display_name AS name, s.stake_pct AS pct
       FROM investor i
       JOIN stake_filing s ON s.id = (
         SELECT id FROM stake_filing
         WHERE investor_id = i.id AND issuer_cik = ? AND is_legacy = 0 AND stake_pct IS NOT NULL AND filed_at <= ?
         ORDER BY filed_at DESC, accession_no DESC LIMIT 1)
       WHERE i.enabled = 1`,
    )
    .all(issuerCik, txnDate) as { id: number; name: string; pct: string }[];
  for (const r of stakes) {
    if (new Decimal(r.pct).gte(SUPERINVESTOR_MIN_STAKE_PCT) && !isExcluded(db, r.id, issuerCik)) {
      add(r.id, r.name, `13D/G ${new Decimal(r.pct).toDecimalPlaces(1)}%`);
    }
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
