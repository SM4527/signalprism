import Decimal from "decimal.js";
import type Database from "better-sqlite3";
import { padCik } from "./match.ts";

/**
 * Stake chains (0.6.2). A "previous %" and an "open stake" belong to one holder's history on one class of one issuer.
 *
 * Chain = same investor, same issuer, same class, and overlapping reporting persons. The persons come from every
 * `stake_person` row of the filing, never from `filer_cik` (a filing is stored once, under whichever list found it, and an
 * issuer can itself be the stored filer) and never from the investor's filer list. Two persons are the same when both have a
 * CIK and it is equal, or when either has none and their normalized names are equal.
 *
 * Class = the full CUSIP; when the filing has none, the only CUSIP this investor has filed on that issuer in any stored
 * filing; when there are several, the normalized class title.
 *
 * Order = filed_at, event_date, accession. A filing joins the chain of the latest earlier filing it overlaps. A combined
 * filing that lists two earlier groups joins that one chain for `prev_stake_pct` and never merges the other; for "latest"
 * (open stake, badge) a filing is superseded by any later filing that shares a reporting person with it.
 */

export interface PersonRef {
  cik: string | null;
  /** Normalized name. */
  name: string;
}

export interface ChainStake {
  /** 0 for a filing that is not stored yet. */
  id: number;
  investorId: number;
  issuerCik: string;
  /** `cusip:<9 chars>` or `title:<normalized class title>`. */
  classKey: string;
  filedAt: string;
  eventDate: string;
  accession: string;
  /** Percent of class, always set here. */
  pct: string;
  prevPct: string | null;
  persons: readonly PersonRef[];
}

const LEGAL_SUFFIX = new Set(["lp", "llc", "llp", "inc", "ltd", "corp", "corporation", "co", "plc", "the"]);

/** Case, punctuation and legal suffixes folded: `Pershing Square Capital Management, L.P.` = `pershing square capital management`. */
export function normalizePersonName(name: string): string {
  const tokens = name
    .toLowerCase()
    .replace(/\./g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim()
    .split(" ")
    .filter((t) => t.length > 0);
  return tokens.filter((t) => !LEGAL_SUFFIX.has(t)).join(" ");
}

export function personRef(cik: string | null, name: string): PersonRef {
  return { cik: cik ? padCik(cik) : null, name: normalizePersonName(name) };
}

const samePerson = (a: PersonRef, b: PersonRef) => (a.cik && b.cik ? a.cik === b.cik : a.name !== "" && a.name === b.name);
const overlaps = (a: readonly PersonRef[], b: readonly PersonRef[]) => a.some((p) => b.some((q) => samePerson(p, q)));

/** The class key of a filing given the CUSIPs the investor has on file for the issuer. */
export function classKeyOf(knownCusips: ReadonlySet<string>, cusip: string | null, classTitle: string | null): string {
  const c = (cusip ?? "").trim().toUpperCase();
  if (c) return `cusip:${c}`;
  if (knownCusips.size === 1) return `cusip:${[...knownCusips][0]}`;
  return `title:${normalizePersonName(classTitle ?? "")}`;
}

/** The CUSIPs the investor has filed on the issuer, from any stored filing. */
export function knownCusips(db: Database.Database, investorId: number, issuerCik: string): Set<string> {
  return new Set(
    (db
      .prepare("SELECT DISTINCT upper(trim(cusip)) FROM stake_filing WHERE investor_id = ? AND issuer_cik = ? AND cusip IS NOT NULL AND trim(cusip) <> ''")
      .pluck()
      .all(investorId, issuerCik) as string[]),
  );
}

/**
 * Every structured (non-legacy, with a percent) stake filing of an investor, in chain order. `extraCusip` is the CUSIP of a
 * filing about to be stored on `issuerCik`: it counts as known, so earlier blank-CUSIP filings already resolve to it.
 */
export function loadChainStakes(db: Database.Database, investorId: number, issuerCik?: string, extraCusip?: string | null): ChainStake[] {
  const rows = db
    .prepare(
      `SELECT id, investor_id, issuer_cik, cusip, class_title, event_date, filed_at, accession_no, stake_pct, prev_stake_pct FROM stake_filing
       WHERE investor_id = ? AND is_legacy = 0 AND stake_pct IS NOT NULL AND issuer_cik IS NOT NULL ${issuerCik ? "AND issuer_cik = ?" : ""}`,
    )
    .all(...(issuerCik ? [investorId, issuerCik] : [investorId])) as {
    id: number; investor_id: number; issuer_cik: string; cusip: string | null; class_title: string | null; event_date: string | null;
    filed_at: string; accession_no: string; stake_pct: string; prev_stake_pct: string | null;
  }[];
  const persons = new Map<number, PersonRef[]>();
  for (const p of db
    .prepare(
      `SELECT sp.stake_filing_id AS id, sp.person_cik AS cik, sp.name FROM stake_person sp JOIN stake_filing s ON s.id = sp.stake_filing_id
       WHERE s.investor_id = ?`,
    )
    .all(investorId) as { id: number; cik: string | null; name: string }[]) {
    persons.set(p.id, [...(persons.get(p.id) ?? []), personRef(p.cik, p.name)]);
  }
  const known = new Map<string, Set<string>>();
  const knownFor = (issuer: string) => {
    if (!known.has(issuer)) {
      const set = knownCusips(db, investorId, issuer);
      const extra = (extraCusip ?? "").trim().toUpperCase();
      if (extra && issuer === issuerCik) set.add(extra);
      known.set(issuer, set);
    }
    return known.get(issuer)!;
  };
  return rows
    .map((r) => ({
      id: r.id,
      investorId: r.investor_id,
      issuerCik: r.issuer_cik,
      classKey: classKeyOf(knownFor(r.issuer_cik), r.cusip, r.class_title),
      filedAt: r.filed_at,
      eventDate: r.event_date ?? "",
      accession: r.accession_no,
      pct: r.stake_pct,
      prevPct: r.prev_stake_pct,
      persons: persons.get(r.id) ?? [],
    }))
    .sort(byOrder);
}

type Ordered = { filedAt: string; eventDate: string; accession: string };
const cmp = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const byOrder = (a: Ordered, b: Ordered) => cmp(a.filedAt, b.filedAt) || cmp(a.eventDate, b.eventDate) || cmp(a.accession, b.accession);

export interface ChainLinks {
  /** Chain number of each filing. */
  chainOf: Map<ChainStake, number>;
  /** The filing each one follows (its chain's previous filing), or null for the first of a chain. */
  prevOf: Map<ChainStake, ChainStake | null>;
}

/** The one chain function: assign every filing to a chain, per investor, issuer and class, in chain order. */
export function linkChains(stakes: readonly ChainStake[]): ChainLinks {
  const chainOf = new Map<ChainStake, number>();
  const prevOf = new Map<ChainStake, ChainStake | null>();
  const groups = new Map<string, ChainStake[]>();
  for (const s of [...stakes].sort(byOrder)) {
    const key = `${s.investorId}|${s.issuerCik}|${s.classKey}`;
    groups.set(key, [...(groups.get(key) ?? []), s]);
  }
  let next = 1;
  for (const group of groups.values()) {
    for (let i = 0; i < group.length; i++) {
      const cur = group[i]!;
      let prev: ChainStake | null = null;
      for (let j = i - 1; j >= 0; j--) {
        if (overlaps(group[j]!.persons, cur.persons)) {
          prev = group[j]!;
          break;
        }
      }
      prevOf.set(cur, prev);
      chainOf.set(cur, prev ? chainOf.get(prev)! : next++);
    }
  }
  return { chainOf, prevOf };
}

/** The percent of the filing `cur` follows in its chain (as if stored now); null when it starts a chain. */
export function previousStakePct(stakes: readonly ChainStake[], cur: ChainStake): string | null {
  return linkChains([...stakes, cur]).prevOf.get(cur)?.pct ?? null;
}

/**
 * The filings no later filing supersedes (as of `asOf`, a filed date, when given): same investor, issuer and class, and a
 * reporting person in common. A filing that overlaps two chains makes the last filing of both not-latest, while
 * `prev_stake_pct` still follows the single chain it joined.
 */
export function chainLatest(stakes: readonly ChainStake[], asOf?: string): ChainStake[] {
  const live = (asOf ? stakes.filter((s) => s.filedAt <= asOf) : [...stakes]).sort(byOrder);
  return live.filter(
    (s, i) => !live.slice(i + 1).some((o) => o.investorId === s.investorId && o.issuerCik === s.issuerCik && o.classKey === s.classKey && overlaps(o.persons, s.persons)),
  );
}

/** True when any chain-latest filing is at or above `minPct` of the class. */
export const hasOpenStake = (latest: readonly ChainStake[], minPct: string) => latest.some((s) => new Decimal(s.pct).gte(minPct));

/** Issuers where the investor has an open stake: the latest filing of any chain on it is at or above `minPct`. */
export function openIssuers(db: Database.Database, investorId: number, minPct: string): Set<string> {
  const out = new Set<string>();
  for (const s of chainLatest(loadChainStakes(db, investorId))) if (new Decimal(s.pct).gte(minPct)) out.add(s.issuerCik);
  return out;
}

/** Rewrite `prev_stake_pct` of every stored filing with the chain rule (migrations 0025 and 0029). Returns the rows changed. */
export function recomputeStakeChains(db: Database.Database): number {
  let changed = 0;
  const set = db.prepare("UPDATE stake_filing SET prev_stake_pct = ? WHERE id = ?");
  for (const investorId of db.prepare("SELECT DISTINCT investor_id FROM stake_filing").pluck().all() as number[]) {
    const all = loadChainStakes(db, investorId);
    const { prevOf } = linkChains(all);
    for (const s of all) {
      const prev = prevOf.get(s)?.pct ?? null;
      if (prev !== s.prevPct) {
        set.run(prev, s.id);
        changed++;
      }
    }
  }
  return changed;
}
