import type Database from "better-sqlite3";
import { parseForm4, SEE_REMARKS } from "../sec/form4-parser.ts";
import type { Role } from "../sec/roles.ts";
import { form4Entries, form4Url, submissionsUrl } from "../sec/submissions.ts";
import { indexFileNames } from "../sec/f13-parser.ts";
import { recomputeIssuer } from "./recompute.ts";

/**
 * One-off for 0.6.2 (Part 3): owners whose officer title is "See Remarks" were stored with the role of the bare flags
 * (OTHER_OFFICER) before 0.6.1 read `<remarks>`. The stored data has no `<remarks>`, so each filing is fetched again
 * (`fetchXml`) and its role re-derived by the current parser. `officer_title_raw` stays as filed; only the role changes.
 *
 * Per filing, in one transaction: a baseline recompute of the issuer must change nothing (otherwise the stored scores or
 * clusters have drifted for a reason other than the role, and the run stops and reports it), then the role is written and
 * the issuer recomputed (scores and clusters). No alert is evaluated, no `notification_log` row is written, returns are
 * untouched, and a cluster the rescore creates or grows is marked as already announced so no later poll pushes it.
 */

export type FetchForm4 = (issuerCik: string, accession: string) => Promise<string | null>;

export interface Candidate {
  filingId: number;
  accession: string;
  issuerCik: string;
  filedAt: string;
  ticker: string | null;
}

export interface RoleChange {
  accession: string;
  ticker: string | null;
  owner: string;
  filedAt: string;
  oldRole: Role;
  newRole: Role;
  oldScore: number;
  newScore: number;
  /** "no cluster" / "cluster of N" before and after. */
  cluster: string;
}

export interface AlsoRescored {
  ticker: string | null;
  owner: string;
  accession: string;
  oldScore: number;
  newScore: number;
}

export interface Drift {
  accession: string;
  ticker: string | null;
  /** What the baseline recompute (no role change) moved. */
  items: string[];
}

export interface RescoreReport {
  candidates: number;
  changed: RoleChange[];
  alsoRescored: AlsoRescored[];
  unchanged: { accession: string; owner: string }[];
  fetchFailed: { accession: string }[];
  parseError: { accession: string }[];
  ownerMismatch: { accession: string }[];
  /** Set when the run stopped because a score or cluster moved for a reason other than the role. */
  drift: Drift | null;
}

const isSeeRemarks = (t: string | null) => t !== null && SEE_REMARKS.test(t);

/** Filings that have a non-superseded signal whose owner's raw title is "See Remarks", oldest first. */
export function candidates(db: Database.Database, only?: string): Candidate[] {
  const rows = db
    .prepare(
      `SELECT DISTINCT f.id AS filingId, f.accession_no AS accession, f.issuer_cik AS issuerCik, f.filed_at AS filedAt,
              coalesce(c.ticker, f.ticker) AS ticker, o.officer_title_raw AS title
       FROM signal s JOIN reporting_owner o ON o.id = s.owner_id JOIN filing f ON f.id = s.filing_id
       LEFT JOIN company c ON c.cik = f.issuer_cik
       WHERE s.superseded_by IS NULL AND s.superseded_by_filing_id IS NULL AND o.officer_title_raw IS NOT NULL ${only ? "AND f.accession_no = ?" : ""}
       ORDER BY f.filed_at, f.accession_no`,
    )
    .all(...(only ? [only] : [])) as (Candidate & { title: string })[];
  const seen = new Set<number>();
  return rows
    .filter((r) => isSeeRemarks(r.title) && !seen.has(r.filingId) && (seen.add(r.filingId), true))
    .map((r) => ({ filingId: r.filingId, accession: r.accession, issuerCik: r.issuerCik, filedAt: r.filedAt, ticker: r.ticker }));
}

interface Snap {
  scores: Map<number, { score: number; parts: string | null; owner: string; accession: string }>;
  clusters: Map<string, { count: number; last: number; members: string }>;
  inCluster: Set<number>;
}

function snapshot(db: Database.Database, issuerCik: string): Snap {
  const scores = new Map<number, { score: number; parts: string | null; owner: string; accession: string }>();
  for (const r of db
    .prepare(
      `SELECT s.id, s.score, s.score_parts_json AS parts, o.owner_name AS owner, f.accession_no AS accession
       FROM signal s JOIN reporting_owner o ON o.id = s.owner_id JOIN filing f ON f.id = s.filing_id WHERE s.issuer_cik = ?`,
    )
    .all(issuerCik) as { id: number; score: number; parts: string | null; owner: string; accession: string }[]) {
    scores.set(r.id, { score: r.score, parts: r.parts, owner: r.owner, accession: r.accession });
  }
  const clusters = new Map<string, { count: number; last: number; members: string }>();
  const inCluster = new Set<number>();
  for (const c of db.prepare("SELECT id, window_start, insider_count, last_alerted_count FROM cluster WHERE issuer_cik = ?").all(issuerCik) as {
    id: number; window_start: string; insider_count: number; last_alerted_count: number;
  }[]) {
    const members = db.prepare("SELECT signal_id FROM cluster_member WHERE cluster_id = ? ORDER BY signal_id").pluck().all(c.id) as number[];
    members.forEach((m) => inCluster.add(m));
    clusters.set(c.window_start, { count: c.insider_count, last: c.last_alerted_count, members: members.join(",") });
  }
  return { scores, clusters, inCluster };
}

function difference(a: Snap, b: Snap): string[] {
  const out: string[] = [];
  for (const [id, x] of a.scores) {
    const y = b.scores.get(id);
    if (y && (x.score !== y.score || x.parts !== y.parts)) out.push(`${x.owner} ${x.accession}: score ${x.score} -> ${y.score}`);
  }
  for (const [w, x] of a.clusters) {
    const y = b.clusters.get(w);
    if (!y || y.count !== x.count || y.members !== x.members) out.push(`cluster ${w}: ${x.count} insiders -> ${y ? y.count : "gone"}`);
  }
  for (const [w, y] of b.clusters) if (!a.clusters.has(w)) out.push(`cluster ${w}: new, ${y.count} insiders`);
  return out;
}

class Rollback extends Error {}

const clusterText = (s: Snap, id: number, db: Database.Database) => {
  if (!s.inCluster.has(id)) return "no cluster";
  const n = db.prepare("SELECT c.insider_count FROM cluster c JOIN cluster_member m ON m.cluster_id = c.id WHERE m.signal_id = ?").pluck().get(id) as number | undefined;
  return `cluster of ${n ?? "?"}`;
};

/**
 * Re-derive the roles from the fetched filings and rescore. `dryRun` runs the same code inside a transaction that is rolled
 * back, so the numbers are exact and nothing is written.
 */
export async function rescoreRemarks(
  db: Database.Database,
  fetchXml: FetchForm4,
  opts: { dryRun?: boolean; limit?: number; accession?: string } = {},
): Promise<RescoreReport> {
  const all = candidates(db, opts.accession);
  const list = opts.limit ? all.slice(0, opts.limit) : all;
  const report: RescoreReport = { candidates: list.length, changed: [], alsoRescored: [], unchanged: [], fetchFailed: [], parseError: [], ownerMismatch: [], drift: null };

  // Fetch first: no transaction is held open across the network.
  const fetched: { c: Candidate; roles: Role[]; names: string[] }[] = [];
  for (const c of list) {
    let xml: string | null = null;
    try {
      xml = await fetchXml(c.issuerCik, c.accession);
    } catch {
      xml = null;
    }
    if (xml === null) {
      report.fetchFailed.push({ accession: c.accession });
      continue;
    }
    const parsed = parseForm4(xml);
    if (!parsed.ok) {
      report.parseError.push({ accession: c.accession });
      continue;
    }
    fetched.push({ c, roles: parsed.form4.owners.map((o) => o.role), names: parsed.form4.owners.map((o) => o.name) });
  }

  const run = () => {
    for (const { c, roles, names } of fetched) {
      const owners = db
        .prepare("SELECT id, owner_name, role, officer_title_raw FROM reporting_owner WHERE filing_id = ? ORDER BY id")
        .all(c.filingId) as { id: number; owner_name: string; role: Role; officer_title_raw: string | null }[];
      if (owners.length !== roles.length || owners.some((o, i) => o.owner_name !== names[i])) {
        report.ownerMismatch.push({ accession: c.accession });
        continue;
      }
      const todo = owners.flatMap((o, i) => (isSeeRemarks(o.officer_title_raw) ? [{ ...o, newRole: roles[i]! }] : []));
      const change = todo.filter((t) => t.role !== t.newRole);
      for (const t of todo.filter((t) => t.role === t.newRole)) report.unchanged.push({ accession: c.accession, owner: t.owner_name });
      if (change.length === 0) continue;

      const issuerCik = c.issuerCik;
      const signalsOf = db.prepare("SELECT id, owner_id, txn_date FROM signal WHERE filing_id = ? AND superseded_by IS NULL AND superseded_by_filing_id IS NULL").all(c.filingId) as {
        id: number; owner_id: number; txn_date: string;
      }[];
      const anchor = signalsOf.map((s) => s.txn_date).sort().at(-1) ?? c.filedAt;
      const entry: { changed: RoleChange[]; also: AlsoRescored[]; drift: Drift | null } = { changed: [], also: [], drift: null };
      try {
        db.transaction(() => {
          const before = snapshot(db, issuerCik);
          recomputeIssuer(db, issuerCik, anchor);
          const baseline = snapshot(db, issuerCik);
          const moved = difference(before, baseline);
          if (moved.length > 0) {
            entry.drift = { accession: c.accession, ticker: c.ticker, items: moved };
            throw new Rollback();
          }
          const setRole = db.prepare("UPDATE reporting_owner SET role = ? WHERE id = ?");
          for (const t of change) setRole.run(t.newRole, t.id);
          recomputeIssuer(db, issuerCik, anchor);
          const after = snapshot(db, issuerCik);
          // A cluster the rescore created or grew is already announced: no later poll may push it.
          const mark = db.prepare("UPDATE cluster SET last_alerted_count = insider_count WHERE issuer_cik = ? AND window_start = ?");
          for (const [w, x] of after.clusters) {
            const was = before.clusters.get(w);
            if (!was || x.count > was.count) mark.run(issuerCik, w);
          }
          const changedOwnerIds = new Set(change.map((t) => t.id));
          for (const t of change) {
            const sig = signalsOf.find((s) => s.owner_id === t.id);
            if (!sig) continue;
            entry.changed.push({
              accession: c.accession, ticker: c.ticker, owner: t.owner_name, filedAt: c.filedAt, oldRole: t.role, newRole: t.newRole,
              oldScore: before.scores.get(sig.id)!.score, newScore: after.scores.get(sig.id)!.score,
              cluster: `${clusterText(before, sig.id, db)} -> ${clusterText(after, sig.id, db)}`,
            });
          }
          const ownSignals = new Set(signalsOf.filter((s) => changedOwnerIds.has(s.owner_id)).map((s) => s.id));
          for (const [id, x] of before.scores) {
            const y = after.scores.get(id);
            if (y && y.score !== x.score && !ownSignals.has(id)) entry.also.push({ ticker: c.ticker, owner: x.owner, accession: x.accession, oldScore: x.score, newScore: y.score });
          }
        })();
      } catch (e) {
        if (!(e instanceof Rollback)) throw e;
      }
      if (entry.drift) {
        report.drift = entry.drift;
        return;
      }
      report.changed.push(...entry.changed);
      report.alsoRescored.push(...entry.also);
    }
  };

  if (opts.dryRun) {
    try {
      db.transaction(() => {
        run();
        throw new Rollback();
      })();
    } catch (e) {
      if (!(e instanceof Rollback)) throw e;
    }
  } else {
    run();
  }
  return report;
}

/**
 * The raw XML of a Form 4 by accession: first the filing's own folder under the issuer's archive path (`index.json`, then
 * the XML files in it), and only if that fails the issuer's recent submissions list. Null when neither has it.
 */
export function archiveFetcher(
  client: { get(url: string): Promise<string> },
  urls: { dataUrl: string; archivesUrl: string },
): FetchForm4 {
  const submissions = new Map<string, ReturnType<typeof form4Entries> | null>();
  return async (issuerCik, accession) => {
    const dir = `${urls.archivesUrl}/Archives/edgar/data/${issuerCik.replace(/^0+/, "")}/${accession.replaceAll("-", "")}`;
    try {
      const names = indexFileNames(await client.get(`${dir}/index.json`)).filter((n) => /^[A-Za-z0-9._-]+\.xml$/.test(n)).sort();
      for (const name of names) {
        const body = await client.get(`${dir}/${name}`);
        const p = parseForm4(body);
        if (p.ok) return body;
      }
    } catch {
      // Fall back to the submissions list.
    }
    if (!submissions.has(issuerCik)) {
      try {
        submissions.set(issuerCik, form4Entries(await client.get(submissionsUrl(urls.dataUrl, issuerCik)), "1900-01-01"));
      } catch {
        submissions.set(issuerCik, null);
      }
    }
    const entry = submissions.get(issuerCik)?.find((e) => e.accession === accession);
    if (!entry?.doc) return null;
    try {
      return await client.get(form4Url(urls.archivesUrl, issuerCik, accession, entry.doc));
    } catch {
      return null;
    }
  };
}
