import Decimal from "decimal.js";
import type Database from "better-sqlite3";
import { holdingRows } from "./f13-holdings.ts";
import { padCik } from "./match.ts";

/**
 * Investor positions per 13F period, materialized in `f13_position` (and one `f13_period` row per period).
 *
 * - **Filer report for a period** = the filer's latest-filed applied filing of that period (an original, or a RESTATEMENT
 *   that replaces it; NEW HOLDINGS stays unapplied until B4). Only the investor's current filers count, as for `is_latest`.
 * - **Investor position** = shares and value summed per CUSIP across the filer reports; `pct_of_portfolio` = value / the sum of
 *   the investor's holdings value in that period (4 decimals). Holdings only: put/call and PRN rows never enter.
 * - **Combined report** (plan 4.2): a report whose `other_managers_json` (a JSON array of `{ name, fileNumber, cik }`, filled by
 *   B4) names another of the investor's filers that also has a report in the period is used alone; the included filer's report
 *   is not summed again. `sources_json` records it.
 * - `issuer_cik` is the `cusip_map` answer at recompute time. Nothing here sends or queues anything.
 *
 * Idempotent: running it again changes nothing (the period's `version` moves only when its positions change).
 */

export interface Report {
  filingId: number;
  accession: string;
  filerCik: string;
  includes: Set<string>;
}

export interface Pos {
  cusip: string;
  cusip6: string;
  name: string;
  title: string | null;
  shares: Decimal;
  value: Decimal;
  accessions: string[];
  top: Decimal;
}

function includedFilers(json: string | null): Set<string> {
  if (!json) return new Set();
  try {
    const v: unknown = JSON.parse(json);
    if (!Array.isArray(v)) return new Set();
    return new Set(v.flatMap((m) => (m && typeof m === "object" && typeof (m as { cik?: unknown }).cik === "string" ? [padCik((m as { cik: string }).cik)] : [])));
  } catch {
    return new Set();
  }
}

/** The reports that count for one period: one per current filer, minus any filer another kept report already includes. */
export function reportsFor(db: Database.Database, investorId: number, period: string): { kept: Report[]; combined: boolean } {
  const current = new Set(db.prepare("SELECT filer_cik FROM investor_filer WHERE investor_id = ?").pluck().all(investorId) as string[]);
  const rows = db
    .prepare(
      `SELECT id, accession_no, filer_cik, other_managers_json FROM f13_filing
       WHERE investor_id = ? AND period_of_report = ? AND applied = 1 ORDER BY filed_at DESC, id DESC`,
    )
    .all(investorId, period) as { id: number; accession_no: string; filer_cik: string; other_managers_json: string | null }[];
  const byFiler = new Map<string, Report>();
  for (const r of rows) {
    if (!current.has(r.filer_cik) || byFiler.has(r.filer_cik)) continue;
    byFiler.set(r.filer_cik, { filingId: r.id, accession: r.accession_no, filerCik: r.filer_cik, includes: includedFilers(r.other_managers_json) });
  }
  const sorted = [...byFiler.values()].sort((a, b) => a.filerCik.localeCompare(b.filerCik));
  const dropped = new Set<string>();
  for (const r of sorted) {
    if (sorted.some((o) => o !== r && !dropped.has(o.filerCik) && o.includes.has(r.filerCik))) dropped.add(r.filerCik);
  }
  return { kept: sorted.filter((r) => !dropped.has(r.filerCik)), combined: dropped.size > 0 };
}

export function positionsFor(db: Database.Database, kept: Report[]): Pos[] {
  const byCusip = new Map<string, Pos>();
  const read = db.prepare(
    `SELECT cusip, cusip6, name_of_issuer, title_of_class, value_usd, shares FROM f13_holding h WHERE h.f13_filing_id = ? AND ${holdingRows("h")} ORDER BY h.id`,
  );
  for (const r of kept) {
    for (const h of read.all(r.filingId) as { cusip: string; cusip6: string; name_of_issuer: string; title_of_class: string | null; value_usd: string; shares: string }[]) {
      const value = new Decimal(h.value_usd);
      const cur = byCusip.get(h.cusip);
      if (!cur) {
        byCusip.set(h.cusip, { cusip: h.cusip, cusip6: h.cusip6, name: h.name_of_issuer, title: h.title_of_class, shares: new Decimal(h.shares), value, accessions: [r.accession], top: value });
        continue;
      }
      cur.shares = cur.shares.plus(h.shares);
      cur.value = cur.value.plus(value);
      if (!cur.accessions.includes(r.accession)) cur.accessions.push(r.accession);
      if (value.gt(cur.top)) {
        cur.top = value;
        cur.name = h.name_of_issuer;
        cur.title = h.title_of_class;
      }
    }
  }
  return [...byCusip.values()].sort((a, b) => a.cusip.localeCompare(b.cusip));
}

/**
 * Rebuild `f13_position` and `f13_period` for one investor: every period with an applied filing, or just `period`.
 * A period left with no report (its filers were removed) loses its positions; its `f13_period` row goes unless a summary was sent.
 */
export function recomputeF13Positions(db: Database.Database, investorId: number, period?: string): void {
  db.transaction(() => {
    const periods =
      period !== undefined
        ? [period]
        : (db.prepare("SELECT DISTINCT period_of_report FROM f13_filing WHERE investor_id = ? AND applied = 1 ORDER BY period_of_report").pluck().all(investorId) as string[]);
    const stale =
      period !== undefined
        ? []
        : (db.prepare("SELECT DISTINCT period FROM f13_position WHERE investor_id = ?").pluck().all(investorId) as string[]).filter((p) => !periods.includes(p));
    const cusipMap = db.prepare("SELECT issuer_cik FROM cusip_map WHERE cusip6 = ?").pluck();
    const existing = db.prepare("SELECT cusip, shares, value_usd, issuer_cik, sources_json FROM f13_position WHERE investor_id = ? AND period = ? ORDER BY cusip");
    const clear = db.prepare("DELETE FROM f13_position WHERE investor_id = ? AND period = ?");
    const insert = db.prepare(
      `INSERT INTO f13_position (investor_id, period, cusip, cusip6, issuer_cik, name_of_issuer, title_of_class, shares, value_usd, pct_of_portfolio, sources_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    for (const p of periods) {
      const { kept, combined } = reportsFor(db, investorId, p);
      const pos = kept.length ? positionsFor(db, kept) : [];
      const total = pos.reduce((n, x) => n.plus(x.value), new Decimal(0));
      const before = JSON.stringify(existing.all(investorId, p));
      clear.run(investorId, p);
      for (const x of pos) {
        insert.run(
          investorId, p, x.cusip, x.cusip6, (cusipMap.get(x.cusip6) as string | undefined) ?? null, x.name, x.title, x.shares.toFixed(0), x.value.toFixed(0),
          total.gt(0) ? x.value.div(total).mul(100).toFixed(4) : "0.0000",
          JSON.stringify(combined ? { accessions: x.accessions, combined: true } : { accessions: x.accessions }),
        );
      }
      if (pos.length === 0) {
        db.prepare("DELETE FROM f13_period WHERE investor_id = ? AND period = ? AND summary_sent_at IS NULL").run(investorId, p);
        continue;
      }
      const changed = before !== JSON.stringify(existing.all(investorId, p));
      db.prepare(
        `INSERT INTO f13_period (investor_id, period, total_value_usd, version) VALUES (?, ?, ?, 1)
         ON CONFLICT (investor_id, period) DO UPDATE SET total_value_usd = excluded.total_value_usd, version = version + ?`,
      ).run(investorId, p, total.toFixed(0), +changed);
    }
    for (const p of stale) {
      clear.run(investorId, p);
      db.prepare("DELETE FROM f13_period WHERE investor_id = ? AND period = ? AND summary_sent_at IS NULL").run(investorId, p);
    }
  })();
}

/** Recompute every investor that has a stored 13F (the migration hook and `backfill:13f`). */
export function recomputeAllF13Positions(db: Database.Database): void {
  for (const id of db.prepare("SELECT DISTINCT investor_id FROM f13_filing").pluck().all() as number[]) recomputeF13Positions(db, id);
}
