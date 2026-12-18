import type Database from "better-sqlite3";
import { pickListedTicker } from "../enrich/price-ticker.ts";
import { CURRENT_13F_FILING_IDS_SQL, holdingRows } from "./f13-holdings.ts";
import { padCik } from "./match.ts";

/**
 * CUSIP to issuer (PLAN section 6), no third-party API. Matching is at the 6-character issuer level. Sources, in
 * `cusip_map.source`: `13dg` (from a stored 13D/13G, confirmed; written by `stake-ingest.ts`), `manual` (confirmed, an
 * explicit human choice that beats the other two), `name` (an exact normalized-name match against `ticker_map`,
 * exactly one issuer CIK, unconfirmed). Ambiguous or no match: no row, the CUSIP stays unresolved and is counted.
 */

/** Trailing tokens dropped from an issuer name, repeatedly (INC, CORP, CO, LTD, PLC, HOLDINGS, COM, NEW + long forms). */
const SUFFIXES = new Set([
  "INC", "INCORPORATED", "CORP", "CORPORATION", "CO", "LTD", "LIMITED", "PLC", "HOLDINGS", "HLDGS", "COM", "NEW",
]);

/** Uppercase, `&` to AND, punctuation to spaces, then trailing suffix tokens and a trailing `CL A` / `CLASS A` dropped. */
export function normalizeIssuerName(name: string): string {
  const t = name.toUpperCase().replaceAll("&", " AND ").replace(/[^A-Z0-9]+/g, " ").trim().split(" ").filter(Boolean);
  for (;;) {
    const last = t.at(-1);
    const prev = t.at(-2);
    if (last !== undefined && t.length > 1 && SUFFIXES.has(last)) t.pop();
    else if (last !== undefined && last.length === 1 && (prev === "CL" || prev === "CLASS") && t.length > 2) t.length -= 2;
    else break;
  }
  return t.join(" ");
}

export interface ResolveCounts {
  /** CUSIPs that already had a map row, or got one now. */
  resolved: number;
  /** Still without a row: ambiguous (several issuers) or no match. */
  unresolved: number;
}

/** normalized name -> distinct issuer CIKs (with one ticker each, alphabetically first). */
function nameIndex(db: Database.Database): Map<string, Map<string, string>> {
  const idx = new Map<string, Map<string, string>>();
  for (const r of db.prepare("SELECT ticker, cik, name FROM ticker_map ORDER BY ticker").all() as { ticker: string; cik: string; name: string }[]) {
    const key = normalizeIssuerName(r.name);
    if (!key) continue;
    const ciks = idx.get(key) ?? new Map<string, string>();
    if (!ciks.has(r.cik)) ciks.set(r.cik, r.ticker);
    idx.set(key, ciks);
  }
  return idx;
}

/**
 * Give every given holding's CUSIP a `name` map row when it has none and its name matches exactly one issuer CIK
 * (two tickers of one CIK, such as share classes, are one match). Never touches an existing row.
 */
export function resolveCusips(db: Database.Database, holdings: { cusip6: string; nameOfIssuer: string }[], now: Date): ResolveCounts {
  const has = db.prepare("SELECT 1 FROM cusip_map WHERE cusip6 = ?");
  const put = db.prepare("INSERT OR IGNORE INTO cusip_map (cusip6, issuer_cik, ticker, source, confirmed, updated_at) VALUES (?, ?, ?, 'name', 0, ?)");
  let index: Map<string, Map<string, string>> | null = null;
  const counts: ResolveCounts = { resolved: 0, unresolved: 0 };
  const seen = new Set<string>();
  for (const h of holdings) {
    if (seen.has(h.cusip6)) continue;
    seen.add(h.cusip6);
    if (has.get(h.cusip6)) {
      counts.resolved++;
      continue;
    }
    index ??= nameIndex(db);
    const ciks = index.get(normalizeIssuerName(h.nameOfIssuer));
    if (ciks?.size === 1) {
      const [[cik, first]] = [...ciks];
      put.run(h.cusip6, cik, pickListedTicker(db, cik) ?? first, now.toISOString());
      counts.resolved++;
    } else counts.unresolved++;
  }
  return counts;
}

/** The `ticker_map` row for a typed ticker or CIK. */
export function findTarget(db: Database.Database, target: string): { cik: string; ticker: string; name: string | null } | undefined {
  const t = target.trim();
  return (db.prepare("SELECT cik, ticker, name FROM ticker_map WHERE ticker = ?").get(t.toUpperCase()) ??
    (/^\d{1,10}$/.test(t) ? db.prepare("SELECT cik, ticker, name FROM ticker_map WHERE cik = ? ORDER BY ticker LIMIT 1").get(padCik(t)) : undefined)) as
    | { cik: string; ticker: string; name: string | null }
    | undefined;
}

export interface PinPreview {
  ticker: string;
  cik: string;
  /** The SEC company name for the typed ticker. */
  secName: string | null;
  /** The name the 13F uses for this CUSIP (newest stored holding), null when no stored holding has it. */
  f13Name: string | null;
  /** The normalized names are equal, or one side is unknown (nothing to compare). */
  match: boolean;
}

/** What a pin would link: the SEC name for the ticker next to the 13F name, and whether they agree. Null for an unknown ticker. */
export function previewPin(db: Database.Database, cusip: string, target: string): PinPreview | null {
  const row = findTarget(db, target);
  if (!row) return null;
  const f13Name =
    (db
      .prepare(
        `SELECT h.name_of_issuer FROM f13_holding h JOIN f13_filing f ON f.id = h.f13_filing_id
         WHERE h.cusip6 = ? AND ${holdingRows("h")} ORDER BY f.period_of_report DESC, f.filed_at DESC, h.id DESC LIMIT 1`,
      )
      .pluck()
      .get(cusip.trim().toUpperCase().slice(0, 6)) as string | undefined) ?? null;
  const match = row.name === null || f13Name === null || normalizeIssuerName(row.name) === normalizeIssuerName(f13Name);
  return { ticker: row.ticker, cik: row.cik, secName: row.name, f13Name, match };
}

/**
 * Pin a CUSIP to an issuer by hand (confirmed, source `manual`). `target` is a ticker from `ticker_map` or a CIK.
 * Replaces a name guess or a 13dg row. Returns false when the target is unknown. No UI yet (10e).
 */
export function setManualCusip(db: Database.Database, cusip: string, target: string, now: Date): boolean {
  const cusip6 = cusip.trim().toUpperCase().slice(0, 6);
  if (cusip6.length !== 6) return false;
  const row = findTarget(db, target);
  if (!row) return false;
  db.prepare(
    `INSERT INTO cusip_map (cusip6, issuer_cik, ticker, source, confirmed, updated_at) VALUES (?, ?, ?, 'manual', 1, ?)
     ON CONFLICT (cusip6) DO UPDATE SET issuer_cik = excluded.issuer_cik, ticker = excluded.ticker, source = 'manual',
       confirmed = 1, updated_at = excluded.updated_at`,
  ).run(cusip6, row.cik, row.ticker, now.toISOString());
  return true;
}

export interface UnresolvedCusip {
  cusip6: string;
  nameOfIssuer: string;
  cusip: string;
  /** Period of the latest 13F that holds it. */
  period: string;
}

/** CUSIPs in the filer's latest 13F with no `cusip_map` row: still listed by name and CUSIP, but they cannot drive a badge. */
export function unresolvedCusips(db: Database.Database, filerCik: string): UnresolvedCusip[] {
  return db
    .prepare(
      `SELECT DISTINCT h.cusip6, h.name_of_issuer AS nameOfIssuer, h.cusip, f.period_of_report AS period
       FROM f13_filing f JOIN f13_holding h ON h.f13_filing_id = f.id
       LEFT JOIN cusip_map m ON m.cusip6 = h.cusip6
       WHERE f.filer_cik = ? AND f.id IN (${CURRENT_13F_FILING_IDS_SQL}) AND ${holdingRows("h")} AND m.cusip6 IS NULL
       ORDER BY h.name_of_issuer, h.cusip`,
    )
    .all(padCik(filerCik)) as UnresolvedCusip[];
}
