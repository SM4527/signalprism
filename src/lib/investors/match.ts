import type Database from "better-sqlite3";

export const padCik = (cik: string) => cik.trim().padStart(10, "0");

interface OwnerRef {
  cik: string | null;
  jointGroupId: string | null;
}

/**
 * The investor each owner's signal belongs to, in owner order (null: none). A filing belongs to an investor when a
 * reporting owner's CIK is in `investor_filer`; every owner of a joint group takes the group's investor, so a joint
 * filing counts once. Used by ingest, so a filing reached through the issuer path matches like one from a filer list.
 */
export function matchInvestors(db: Database.Database, owners: OwnerRef[]): (number | null)[] {
  const ciks = owners.flatMap((o) => (o.cik ? [padCik(o.cik)] : []));
  if (ciks.length === 0) return owners.map(() => null);
  const find = db.prepare("SELECT investor_id FROM investor_filer WHERE filer_cik = ?").pluck();
  const own = owners.map((o) => (o.cik ? ((find.get(padCik(o.cik)) as number | undefined) ?? null) : null));
  const byGroup = new Map<string, number>();
  owners.forEach((o, i) => {
    const id = own[i];
    if (o.jointGroupId && id !== null && !byGroup.has(o.jointGroupId)) byGroup.set(o.jointGroupId, id);
  });
  return owners.map((o, i) => own[i] ?? (o.jointGroupId ? (byGroup.get(o.jointGroupId) ?? null) : null));
}

/**
 * Record the issuer of an investor's signal: a company row that is not on the watch list (`active = 0`) with
 * `in_followed = 1`, or just the flag on a row that exists. The watch-list refresh recomputes `active` from the
 * watch sources, so a followed-only row is never polled.
 */
export function markFollowedIssuer(
  db: Database.Database,
  c: { cik: string; ticker: string | null; name: string | null },
  now: string,
): void {
  db.prepare(
    `INSERT INTO company (cik, ticker, name, active, in_followed, added_at) VALUES (?, ?, ?, 0, 1, ?)
     ON CONFLICT (cik) DO UPDATE SET in_followed = 1`,
  ).run(c.cik, c.ticker ?? c.cik, c.name, now);
}
