import Decimal from "decimal.js";
import type Database from "better-sqlite3";
import { padCik } from "./match.ts";

/**
 * Stake chains (0.6.1). A "previous %" and an "open stake" are per filer, never across the different filers of one
 * investor: Pershing's old and new filing entities each have their own history on an issuer.
 *
 * A filing belongs to a chain by the investor's own CIKs on it: its reporting persons that are listed filers of the
 * investor, plus the filer list it was polled under (a joint filing is stored once, whichever co-filer's list found it, so
 * the person CIKs are what stays the same). Two filings are the same filer's when they are the same investor, issuer and
 * class (`cusip6`) and their own-CIK sets overlap.
 */

export interface ChainStake {
  id: number;
  investorId: number;
  issuerCik: string;
  /** First six characters of the CUSIP (the class), "" when the filing has none. */
  cusip6: string;
  filedAt: string;
  accession: string;
  /** Percent of class, always set here. */
  pct: string;
  prevPct: string | null;
  own: ReadonlySet<string>;
}

/** The investor's own CIKs on a filing: persons that are its filers, plus the list it was polled under. */
export function ownCiks(db: Database.Database, investorId: number, personCiks: (string | null)[], polledFiler: string): Set<string> {
  const filers = new Set(db.prepare("SELECT filer_cik FROM investor_filer WHERE investor_id = ?").pluck().all(investorId) as string[]);
  const own = new Set<string>([padCik(polledFiler)]);
  for (const c of personCiks) if (c && filers.has(padCik(c))) own.add(padCik(c));
  return own;
}

/** Every structured (non-legacy, with a percent) stake filing of an investor, oldest first. */
export function loadChainStakes(db: Database.Database, investorId: number, issuerCik?: string): ChainStake[] {
  const filers = new Set(db.prepare("SELECT filer_cik FROM investor_filer WHERE investor_id = ?").pluck().all(investorId) as string[]);
  const rows = db
    .prepare(
      `SELECT id, investor_id, issuer_cik, cusip, filed_at, accession_no, stake_pct, prev_stake_pct, filer_cik FROM stake_filing
       WHERE investor_id = ? AND is_legacy = 0 AND stake_pct IS NOT NULL AND issuer_cik IS NOT NULL ${issuerCik ? "AND issuer_cik = ?" : ""}
       ORDER BY filed_at, accession_no`,
    )
    .all(...(issuerCik ? [investorId, issuerCik] : [investorId])) as {
    id: number; investor_id: number; issuer_cik: string; cusip: string | null; filed_at: string; accession_no: string; stake_pct: string; prev_stake_pct: string | null; filer_cik: string;
  }[];
  const persons = new Map<number, string[]>();
  for (const p of db
    .prepare(
      `SELECT sp.stake_filing_id AS id, sp.person_cik AS cik FROM stake_person sp JOIN stake_filing s ON s.id = sp.stake_filing_id
       WHERE s.investor_id = ? AND sp.person_cik IS NOT NULL`,
    )
    .all(investorId) as { id: number; cik: string }[]) {
    persons.set(p.id, [...(persons.get(p.id) ?? []), p.cik]);
  }
  return rows.map((r) => ({
    id: r.id,
    investorId: r.investor_id,
    issuerCik: r.issuer_cik,
    cusip6: (r.cusip ?? "").slice(0, 6),
    filedAt: r.filed_at,
    accession: r.accession_no,
    pct: r.stake_pct,
    prevPct: r.prev_stake_pct,
    own: new Set([padCik(r.filer_cik), ...(persons.get(r.id) ?? []).map(padCik).filter((c) => filers.has(c))]),
  }));
}

const overlaps = (a: ReadonlySet<string>, b: ReadonlySet<string>) => [...a].some((c) => b.has(c));
const sameClass = (a: ChainStake, b: ChainStake) => a.issuerCik === b.issuerCik && a.cusip6 === b.cusip6;
const before = (a: { filedAt: string; accession: string }, b: { filedAt: string; accession: string }) =>
  a.filedAt < b.filedAt || (a.filedAt === b.filedAt && a.accession < b.accession);

/** The percent of the same filer's previous filing on the same issuer and class; null when there is none. */
export function previousStakePct(
  stakes: readonly ChainStake[],
  cur: { issuerCik: string; cusip6: string; filedAt: string; accession: string; own: ReadonlySet<string> },
): string | null {
  let best: ChainStake | null = null;
  for (const s of stakes) {
    if (s.issuerCik !== cur.issuerCik || s.cusip6 !== cur.cusip6 || !before(s, cur) || !overlaps(s.own, cur.own)) continue;
    if (!best || before(best, s)) best = s;
  }
  return best?.pct ?? null;
}

/**
 * The latest filing of each filer on each issuer and class (as of `asOf`, a filed date, when given): a filing with no
 * later filing of the same chain.
 */
export function chainLatest(stakes: readonly ChainStake[], asOf?: string): ChainStake[] {
  const live = asOf ? stakes.filter((s) => s.filedAt <= asOf) : stakes;
  return live.filter((s) => !live.some((o) => o !== s && sameClass(o, s) && before(s, o) && overlaps(o.own, s.own)));
}

/** True when any chain-latest filing is at or above `minPct` of the class. */
export const hasOpenStake = (latest: readonly ChainStake[], minPct: string) => latest.some((s) => new Decimal(s.pct).gte(minPct));

/** Issuers where the investor has an open stake: any filer's latest filing on it is at or above `minPct`. */
export function openIssuers(db: Database.Database, investorId: number, minPct: string): Set<string> {
  const out = new Set<string>();
  for (const s of chainLatest(loadChainStakes(db, investorId))) if (new Decimal(s.pct).gte(minPct)) out.add(s.issuerCik);
  return out;
}

/** Rewrite `prev_stake_pct` of every stored filing with the same-filer rule (migration 0025). Returns the rows changed. */
export function recomputeStakeChains(db: Database.Database): number {
  let changed = 0;
  const set = db.prepare("UPDATE stake_filing SET prev_stake_pct = ? WHERE id = ?");
  for (const investorId of db.prepare("SELECT DISTINCT investor_id FROM stake_filing").pluck().all() as number[]) {
    const all = loadChainStakes(db, investorId);
    for (const s of all) {
      const prev = previousStakePct(all, s);
      if (prev !== s.prevPct) {
        set.run(prev, s.id);
        changed++;
      }
    }
  }
  return changed;
}
