import type Database from "better-sqlite3";
import { pickListedTicker } from "../enrich/price-ticker.ts";

/**
 * The one ticker shown for a 13F holding or stake issuer: (1) `cusip_map.ticker` when set (a manual pin wins; the
 * writers store the listed ticker), (2) the issuer's exchange-listed ticker, (3) the first SEC ticker. Null when the
 * issuer is not resolved (no CIK), shown as "(unresolved)".
 * `cusip6` is the holding's CUSIP when known; otherwise the issuer's `cusip_map` row is used (manual first).
 */
export function labelTicker(db: Database.Database, cik: string | null, cusip6: string | null = null): string | null {
  if (!cik) return null;
  const mapped = cusip6
    ? (db.prepare("SELECT ticker FROM cusip_map WHERE cusip6 = ? AND ticker IS NOT NULL").pluck().get(cusip6) as string | undefined)
    : (db
        .prepare("SELECT ticker FROM cusip_map WHERE issuer_cik = ? AND ticker IS NOT NULL ORDER BY (source = 'manual') DESC, confirmed DESC, cusip6 LIMIT 1")
        .pluck()
        .get(cik) as string | undefined);
  if (mapped) return mapped;
  return pickListedTicker(db, cik) ?? (db.prepare("SELECT ticker FROM ticker_map WHERE cik = ? ORDER BY ticker LIMIT 1").pluck().get(cik) as string | undefined) ?? null;
}

export interface RelabelChange {
  cusip6: string;
  from: string | null;
  to: string;
  source: string;
}

/**
 * One-off: recompute the ticker of every non-manual `cusip_map` row (`name` and `13dg`) with the listed-ticker ranking,
 * leaving `manual` rows (pins and overrides) alone. Idempotent: a second run changes nothing. `dryRun` only lists.
 */
export function relabelCusipTickers(db: Database.Database, now: Date, dryRun = false): RelabelChange[] {
  const rows = db.prepare("SELECT cusip6, issuer_cik, ticker, source FROM cusip_map WHERE source <> 'manual' ORDER BY cusip6").all() as {
    cusip6: string; issuer_cik: string; ticker: string | null; source: string;
  }[];
  const changes: RelabelChange[] = [];
  const set = db.prepare("UPDATE cusip_map SET ticker = ?, updated_at = ? WHERE cusip6 = ?");
  for (const r of rows) {
    const best = pickListedTicker(db, r.issuer_cik);
    if (best === null || best === r.ticker) continue;
    changes.push({ cusip6: r.cusip6, from: r.ticker, to: best, source: r.source });
    if (!dryRun) set.run(best, now.toISOString(), r.cusip6);
  }
  return changes;
}
