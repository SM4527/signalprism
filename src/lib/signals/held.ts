import type Database from "better-sqlite3";

export type HeldVia = "direct" | "funds" | null;

/**
 * How a company is held: direct wins over funds. `in_funds_exposure` (FolioPrism exposure lookup, beyond the
 * Top 50) counts as funds for labels only; it never touches the watch list.
 */
export const heldViaOf = (c: { in_direct: number; in_funds: number; in_funds_exposure: number } | undefined | null): HeldVia =>
  c?.in_direct ? "direct" : c?.in_funds || c?.in_funds_exposure ? "funds" : null;

/**
 * Set `in_portfolio` and `held_via` on every signal of one issuer from the company's current flags
 * (direct wins over funds). It reflects holdings now, so older signals show today's holdings.
 */
export function syncHeldVia(db: Database.Database, issuerCik: string): void {
  const c = db.prepare("SELECT in_direct, in_funds, in_funds_exposure FROM company WHERE cik = ?").get(issuerCik) as
    | { in_direct: number; in_funds: number; in_funds_exposure: number }
    | undefined;
  const heldVia = heldViaOf(c);
  db.prepare("UPDATE signal SET in_portfolio = ?, held_via = ? WHERE issuer_cik = ?").run(+(heldVia !== null), heldVia, issuerCik);
}
