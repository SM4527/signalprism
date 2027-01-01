import type Database from "better-sqlite3";
import { toLine, type LineRow } from "../signals/reclassify.ts";
import { selectBuys } from "../signals/signal-builder.ts";

/** Security titles only: a footnote defining the ADS also appears in filings that bought common shares alone. */
const ADS_TITLE = /american depositary (share|receipt)s?|\bAD[SR]s?\b/i;

export type AdsTag = "ADS" | "ADS + ordinary";

/** What the bought securities are, from their titles: all ADS, some, or none (null). */
export function adsTag(titles: string[]): AdsTag | null {
  const ads = titles.filter((t) => ADS_TITLE.test(t)).length;
  if (ads === 0) return null;
  return ads === titles.length ? "ADS" : "ADS + ordinary";
}

/** The tag of each of an issuer's filings that has one, from the same lines its signal was built from. */
export function adsTags(db: Database.Database, issuerCik: string): Map<number, AdsTag> {
  // By filing, not owner: a joint filing's lines all hang on its first owner.
  const rows = db
    .prepare("SELECT t.* FROM transaction_line t JOIN filing f ON f.id = t.filing_id WHERE f.issuer_cik = ? ORDER BY t.filing_id, t.seq")
    .all(issuerCik) as (LineRow & { filing_id: number })[];
  const tags = new Map<number, AdsTag>();
  for (const [filingId, lines] of Map.groupBy(rows, (r) => r.filing_id)) {
    const picked = selectBuys(lines.map(toLine), lines.some((l) => l.plan_10b51 === 1));
    const tag = picked && adsTag(picked.buys.map((l) => l.securityTitle));
    if (tag) tags.set(filingId, tag);
  }
  return tags;
}
