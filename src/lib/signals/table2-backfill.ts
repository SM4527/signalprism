import type Database from "better-sqlite3";
import { markFollowedIssuer, matchInvestors } from "../investors/match.ts";
import { stampSuperinvestor } from "../investors/superinvestor.ts";
import { parseForm4 } from "../sec/form4-parser.ts";
import { normalizeTicker } from "../sec/ticker.ts";
import { persistSignals } from "./persist.ts";
import { recomputeIssuer } from "./recompute.ts";
import { buildSignals, isNonCommon } from "./signal-builder.ts";

/**
 * One-off for 0.6.1 (Part 7): Table II purchases of a convertible class (Berkshire Class A) that were stored as audit
 * lines before the parser knew the exception. The stored lines do not carry the conversion price, exercise or expiration
 * dates, so the affected filings are fetched again (`fetchXml`, through the existing SEC client in the script) and run
 * through the current parser and builder. A new signal is always historical: it never pushes, whatever the filing's age
 * (no alert is evaluated here). The badge is decided at insert as usual; returns come from the daily job.
 * Idempotent: a filing whose owner already has a signal is listed as skipped and left alone.
 */

export interface BackfillItem {
  accession: string;
  issuerCik: string;
  filedAt: string;
  owner: string;
  shares: string;
  value: string;
  securityClass: string | null;
}

export interface BackfillSkip {
  accession: string;
  issuerCik: string;
  owner: string;
  reason: "already_has_signal" | "no_qualifying_lines" | "fetch_failed" | "parse_error";
}

export interface BackfillReport {
  candidates: number;
  inserted: BackfillItem[];
  skipped: BackfillSkip[];
}

export type FetchForm4 = (issuerCik: string, accession: string) => Promise<string | null>;

/** Filings with a stored Table II code P line that has shares and a price and is not marked yet, oldest first. */
export function candidateFilings(db: Database.Database, only?: string): { id: number; accession: string; issuerCik: string; filedAt: string }[] {
  const rows = db
    .prepare(
      `SELECT DISTINCT f.id, f.accession_no AS accession, f.issuer_cik AS issuerCik, f.filed_at AS filedAt, t.security_title AS title
       FROM transaction_line t JOIN filing f ON f.id = t.filing_id
       WHERE t.table_no = 2 AND t.code = 'P' AND t.shares IS NOT NULL AND t.price IS NOT NULL AND t.convertible_buy = 0
         AND f.parse_error IS NULL ${only ? "AND f.accession_no = ?" : ""}
       ORDER BY f.filed_at, f.accession_no`,
    )
    .all(...(only ? [only] : [])) as { id: number; accession: string; issuerCik: string; filedAt: string; title: string | null }[];
  const seen = new Set<number>();
  return rows
    .filter((r) => !isNonCommon(r.title ?? ""))
    .filter((r) => (seen.has(r.id) ? false : (seen.add(r.id), true)))
    .map(({ id, accession, issuerCik, filedAt }) => ({ id, accession, issuerCik, filedAt }));
}

export async function backfillTable2Purchases(
  db: Database.Database,
  fetchXml: FetchForm4,
  opts: { dryRun?: boolean; limit?: number; accession?: string } = {},
): Promise<BackfillReport> {
  const all = candidateFilings(db, opts.accession);
  const candidates = opts.limit ? all.slice(0, opts.limit) : all;
  const report: BackfillReport = { candidates: candidates.length, inserted: [], skipped: [] };

  for (const c of candidates) {
    const skip = (owner: string, reason: BackfillSkip["reason"]) => report.skipped.push({ accession: c.accession, issuerCik: c.issuerCik, owner, reason });
    let xml: string | null;
    try {
      xml = await fetchXml(c.issuerCik, c.accession);
    } catch {
      skip("", "fetch_failed");
      continue;
    }
    if (xml === null) {
      skip("", "fetch_failed");
      continue;
    }
    const parsed = parseForm4(xml);
    if (!parsed.ok) {
      skip("", "parse_error");
      continue;
    }
    const form = parsed.form4;
    const marked = form.lines.filter((l) => l.table === 2 && l.convertibleBuy);
    if (marked.length === 0) {
      skip("", "no_qualifying_lines");
      continue;
    }
    const signals = buildSignals(form, c.filedAt);
    const ownerIds = (db.prepare("SELECT id FROM reporting_owner WHERE filing_id = ? ORDER BY id").pluck().all(c.id) as number[]);
    if (signals.length === 0 || ownerIds.length !== form.owners.length) {
      skip("", "no_qualifying_lines");
      continue;
    }
    const has = db.prepare("SELECT 1 FROM signal WHERE filing_id = ? AND owner_id = ?");
    const fresh = signals.map((_, i) => i).filter((i) => {
      if (!has.get(c.id, ownerIds[i])) return true;
      skip(signals[i].owner.name, "already_has_signal");
      return false;
    });
    if (fresh.length === 0) continue;
    for (const i of fresh) {
      report.inserted.push({ accession: c.accession, issuerCik: c.issuerCik, filedAt: c.filedAt, owner: signals[i].owner.name, shares: signals[i].shares, value: signals[i].value, securityClass: signals[i].securityClass });
    }
    if (opts.dryRun) continue;

    db.transaction(() => {
      const mark = db.prepare("UPDATE transaction_line SET convertible_buy = 1 WHERE filing_id = ? AND table_no = 2 AND seq = ?");
      for (const l of marked) mark.run(c.id, l.seq);
      // The roles of the signals' owners are read from the stored owner row; refresh them (the title may come from <remarks>).
      const setRole = db.prepare("UPDATE reporting_owner SET role = ? WHERE id = ?");
      for (const i of fresh) setRole.run(signals[i].owner.role, ownerIds[i]);
      const investorIds = matchInvestors(db, form.owners);
      const watched = db.prepare("SELECT active FROM company WHERE cik = ?").pluck().get(form.issuerCik) === 1;
      const origin = fresh.map((i) => ({
        investorId: investorIds[i] ?? null,
        source: investorIds[i] != null && !watched ? ("investor" as const) : ("watchlist" as const),
      }));
      if (origin.some((o) => o.investorId !== null)) {
        const mapped = db.prepare("SELECT ticker FROM ticker_map WHERE cik = ? ORDER BY ticker LIMIT 1").pluck().get(form.issuerCik) as string | undefined;
        markFollowedIssuer(db, { cik: form.issuerCik, ticker: normalizeTicker(form.tickerRaw, form.issuerCik) ?? mapped ?? null, name: form.issuerName }, new Date().toISOString());
      }
      const ids = persistSignals(db, c.id, form.issuerCik, fresh.map((i) => ownerIds[i]), fresh.map((i) => signals[i]), true, origin);
      stampSuperinvestor(db, ids);
      const anchor = fresh.map((i) => signals[i].txnDate).sort().at(-1) ?? c.filedAt;
      recomputeIssuer(db, form.issuerCik, anchor);
      // No evaluateAlerts: a backfilled signal never pushes.
    })();
  }
  return report;
}
