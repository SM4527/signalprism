import Decimal from "decimal.js";
import type Database from "better-sqlite3";
import { filingIndexUrl } from "../sec/links.ts";
import { parseF13InfoTable, parseF13Primary, type F13Holding, type F13Row } from "../sec/f13-parser.ts";
import { saveFilerParseError } from "../store/filings.ts";
import { resolveCusips, type ResolveCounts } from "./cusip.ts";
import { refreshF13 } from "./f13-changes.ts";
import { affectedPeriods, queueF13Notifications } from "./f13-summary.ts";
import type { CompletedVia } from "./f13-status.ts";
import { padCik } from "./match.ts";

export interface F13Input {
  accession: string;
  /** The followed filer CIK whose submissions list carried the filing. */
  filerCik: string;
  investorId: number;
  filedAt: string;
  primaryXml: string;
  /** The information table; null for a notice (13F-NT) or when it could not be found. */
  infoTableXml: string | null;
  /** How a period that becomes complete through this filing is recorded. Default `poll`. */
  via?: CompletedVia;
  /** Live poll only: queue the quarter summary/correction this filing may complete. Absent for backfill and the sample seed. */
  notify?: { mock: boolean };
}

export type F13Result =
  | { status: "duplicate" }
  | { status: "parse_error"; error: string }
  | ({ status: "stored"; f13FilingId: number; applied: boolean; isLatest: boolean } & ResolveCounts);

/** Only a stored filing is a duplicate: one recorded in `filer_parse_error` is read again (the cause may be fixed) and its error cleared when it stores. */
const seen = (db: Database.Database, accession: string) => db.prepare("SELECT 1 FROM f13_filing WHERE accession_no = ?").get(accession) !== undefined;

/**
 * Store one 13F-HR, 13F-HR/A, 13F-NT or 13F-NT/A of a followed filer. A surprise is a `filer_parse_error` and the poll goes on.
 * Nothing here sends or queues an alert: a 13F never alerts.
 * - Original, RESTATEMENT and NEW HOLDINGS: applied (a NEW HOLDINGS whose table was not found stays `applied = 0` until
 *   `backfill:13f --refetch` applies it). A RESTATEMENT replaces the filer's report of the period, earlier NEW HOLDINGS included;
 *   NEW HOLDINGS rows join the report (`f13-report.ts`).
 * - A notice (13F-NT, NT/A): `report_type = 'NOTICE'`, `applied = 0`, no rows. It counts as "filed" for the filer (`f13-status.ts`).
 * - Every information-table row is stored (`f13_holding`, with put/call and SH/PRN); `row_count` and `total_value_usd` count
 *   the holdings only. Older periods' rows are kept.
 * - Afterwards positions, statuses, changes and `is_latest` are refreshed for the period (`refreshF13`).
 */
export function ingestF13Filing(db: Database.Database, input: F13Input, now: Date): F13Result {
  if (seen(db, input.accession)) return { status: "duplicate" };
  const filerCik = padCik(input.filerCik);
  const fail = (error: string): F13Result => {
    saveFilerParseError(db, input.accession, filerCik, input.filedAt, error, now);
    return { status: "parse_error", error };
  };
  const primary = parseF13Primary(input.primaryXml);
  if (!primary.ok) return fail(primary.error);
  const p = primary.primary;
  const notice = p.reportType === "NOTICE";

  let holdings: F13Holding[] = [];
  let rows: F13Row[] = [];
  let warning: string | null = null;
  let applied = !notice;
  if (!notice) {
    if (input.infoTableXml === null) {
      if (p.amendmentType !== "NEW HOLDINGS") return fail("no_info_table");
      applied = false;
    } else {
      const table = parseF13InfoTable(input.infoTableXml);
      if (!table.ok) return fail(table.error);
      holdings = table.table.holdings;
      rows = table.table.rows;
      const unknown = table.table.unknownPutCallRows;
      if (unknown > 0) warning = `${unknown} row${unknown === 1 ? "" : "s"} with unknown putCall skipped`;
    }
    if (p.summaryTotalsMissing) warning = warning ? `${warning}; summary totals missing` : "summary totals missing";
  }
  const managers = p.coverManagers.length || p.includedManagers.length ? JSON.stringify({ cover: p.coverManagers, included: p.includedManagers }) : null;

  return db.transaction((): F13Result => {
    db.prepare("DELETE FROM filer_parse_error WHERE accession_no = ?").run(input.accession);
    const total = applied ? holdings.reduce((n, h) => n.plus(h.valueUsd), new Decimal(0)).toFixed(0) : notice ? null : p.tableValueTotal;
    const id = Number(
      db
        .prepare(
          `INSERT INTO f13_filing
             (accession_no, investor_id, filer_cik, period_of_report, filed_at, amendment_type, amendment_no, applied, is_latest, total_value_usd, row_count, parse_warning, doc_url, created_at,
              report_type, other_managers_json, form13f_file_number)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.accession, input.investorId, filerCik, p.period, input.filedAt, p.amendmentType, p.amendmentNo, +applied, total,
          applied ? holdings.length : (p.tableEntryTotal ?? 0), warning, filingIndexUrl(filerCik, input.accession), now.toISOString(),
          p.reportType, managers, p.filerFileNumber,
        ).lastInsertRowid,
    );
    const insert = db.prepare(
      "INSERT INTO f13_holding (f13_filing_id, cusip, cusip6, name_of_issuer, title_of_class, value_usd, shares, put_call, ssh_prn_type) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    // Every row is stored (put/call and PRN too); only the holdings count (total, row_count, CUSIP resolution).
    for (const r of rows) insert.run(id, r.cusip, r.cusip6, r.nameOfIssuer, r.titleOfClass, r.valueUsd, r.shares, r.putCall, r.sshPrnType);

    // Positions, statuses, changes and the latest flags of this period (and the quarter after it) only. Nothing else:
    // a backfilled older period changes no alert and no cursor.
    const opts = { via: input.via ?? "poll", now };
    const notify = input.notify
      ? { mock: input.notify.mock, trigger: "poll" as const, cause: { accession: input.accession, filedAt: input.filedAt, period: p.period } }
      : undefined;
    refreshF13(db, input.investorId, p.period, opts);
    const isLatest = db.prepare("SELECT is_latest FROM f13_filing WHERE id = ?").pluck().get(id) === 1;
    const counts = isLatest ? resolveCusips(db, holdings, now) : { resolved: 0, unresolved: 0 };
    // A fresh CUSIP resolution changes `issuer_cik` (a snapshot on the positions): one more pass.
    // A resolution can mark an issuer excluded, so a summary is queued only from the final state (never before it).
    if (counts.resolved > 0) refreshF13(db, input.investorId, p.period, { ...opts, notify });
    else if (notify) queueF13Notifications(db, input.investorId, notify, now, affectedPeriods(p.period));
    return { status: "stored", f13FilingId: id, applied, isLatest, ...counts };
  })();
}

/**
 * Apply a stored NEW HOLDINGS (`applied = 0`, no rows) from its information table: insert the rows, mark it applied and refresh
 * the period. Used by `backfill:13f --refetch`. A table that does not parse leaves the filing as it was.
 */
export function applyNewHoldings(db: Database.Database, filingId: number, infoTableXml: string, now: Date, via: CompletedVia): { status: "applied" } | { status: "parse_error"; error: string } | { status: "not_pending" } {
  const f = db.prepare("SELECT investor_id, period_of_report, amendment_type, applied FROM f13_filing WHERE id = ?").get(filingId) as
    | { investor_id: number; period_of_report: string; amendment_type: string | null; applied: number }
    | undefined;
  if (!f || f.applied === 1 || f.amendment_type !== "NEW HOLDINGS") return { status: "not_pending" };
  const table = parseF13InfoTable(infoTableXml);
  if (!table.ok) return { status: "parse_error", error: table.error };
  db.transaction(() => {
    const insert = db.prepare(
      "INSERT INTO f13_holding (f13_filing_id, cusip, cusip6, name_of_issuer, title_of_class, value_usd, shares, put_call, ssh_prn_type) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    for (const r of table.table.rows) insert.run(filingId, r.cusip, r.cusip6, r.nameOfIssuer, r.titleOfClass, r.valueUsd, r.shares, r.putCall, r.sshPrnType);
    const total = table.table.holdings.reduce((n, h) => n.plus(h.valueUsd), new Decimal(0)).toFixed(0);
    db.prepare("UPDATE f13_filing SET applied = 1, row_count = ?, total_value_usd = ? WHERE id = ?").run(table.table.holdings.length, total, filingId);
    refreshF13(db, f.investor_id, f.period_of_report, { via, now });
  })();
  return { status: "applied" };
}
