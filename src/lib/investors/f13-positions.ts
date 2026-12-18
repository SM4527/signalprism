import Decimal from "decimal.js";
import type Database from "better-sqlite3";
import { holdingRows } from "./f13-holdings.ts";
import { markSuperseded, reportsFor, type Report } from "./f13-report.ts";

export { reportsFor, type Report };

/**
 * Investor positions per 13F period, materialized in `f13_position` (and one `f13_period` row per period).
 *
 * - **Filer report for a period** = the filer's base report (latest RESTATEMENT, else the original) plus every NEW HOLDINGS
 *   filed after it (`f13-report.ts`). Only the investor's current filers count.
 * - **Investor position** = shares and value summed per CUSIP across the filer reports; `pct_of_portfolio` = value / the sum of
 *   the investor's holdings value in that period (4 decimals). Holdings only: put/call and PRN rows never enter.
 * - **Combined report** (plan 4.2): a report whose `other_managers_json.included` (summary page) names another of the investor's
 *   filers (by CIK or 13F file number) that also has a report in the period is used alone; the included filer's report is not
 *   summed again. `sources_json` records it.
 * - `issuer_cik` is the `cusip_map` answer at recompute time. Nothing here sends or queues anything.
 *
 * Idempotent: running it again changes nothing (the period's `version` moves only when its positions change).
 */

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

export function positionsFor(db: Database.Database, kept: Report[]): Pos[] {
  const byCusip = new Map<string, Pos>();
  const read = db.prepare(
    `SELECT cusip, cusip6, name_of_issuer, title_of_class, value_usd, shares FROM f13_holding h WHERE h.f13_filing_id = ? AND ${holdingRows("h")} ORDER BY h.id`,
  );
  // Every filing of a filer's report (the base and the NEW HOLDINGS after it): rows add per CUSIP like sub-manager rows.
  for (const f of kept.flatMap((r) => r.filings)) {
    for (const h of read.all(f.id) as { cusip: string; cusip6: string; name_of_issuer: string; title_of_class: string | null; value_usd: string; shares: string }[]) {
      const value = new Decimal(h.value_usd);
      const cur = byCusip.get(h.cusip);
      if (!cur) {
        byCusip.set(h.cusip, { cusip: h.cusip, cusip6: h.cusip6, name: h.name_of_issuer, title: h.title_of_class, shares: new Decimal(h.shares), value, accessions: [f.accession], top: value });
        continue;
      }
      cur.shares = cur.shares.plus(h.shares);
      cur.value = cur.value.plus(value);
      if (!cur.accessions.includes(f.accession)) cur.accessions.push(f.accession);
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
 * A period left with no report (its filers were removed) loses its positions; its `f13_period` row stays while a
 * current filer has any filing for it (a notice counts: statuses live on that row), else goes unless a summary was sent.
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
    // issuer_cik is a snapshot of the CUSIP map, not part of the position: a fresh resolution does not move the period version.
    const existing = db.prepare("SELECT cusip, shares, value_usd, sources_json FROM f13_position WHERE investor_id = ? AND period = ? ORDER BY cusip");
    const clear = db.prepare("DELETE FROM f13_position WHERE investor_id = ? AND period = ?");
    const insert = db.prepare(
      `INSERT INTO f13_position (investor_id, period, cusip, cusip6, issuer_cik, name_of_issuer, title_of_class, shares, value_usd, pct_of_portfolio, sources_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const hasFiling = db.prepare(
      `SELECT 1 FROM f13_filing WHERE investor_id = ? AND period_of_report = ? AND filer_cik IN (SELECT filer_cik FROM investor_filer WHERE investor_id = ?)`,
    );
    const dropRow = db.prepare("DELETE FROM f13_period WHERE investor_id = ? AND period = ? AND summary_sent_at IS NULL");
    for (const p of periods) {
      markSuperseded(db, investorId, p);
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
        if (!hasFiling.get(investorId, p, investorId)) dropRow.run(investorId, p);
        else db.prepare("UPDATE f13_period SET total_value_usd = '0' WHERE investor_id = ? AND period = ?").run(investorId, p);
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
      if (!hasFiling.get(investorId, p, investorId)) dropRow.run(investorId, p);
    }
  })();
}

/** Recompute every investor that has a stored 13F (the migration hook and `backfill:13f`). */
export function recomputeAllF13Positions(db: Database.Database): void {
  for (const id of db.prepare("SELECT DISTINCT investor_id FROM f13_filing").pluck().all() as number[]) recomputeF13Positions(db, id);
}
