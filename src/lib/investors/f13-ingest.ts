import Decimal from "decimal.js";
import type Database from "better-sqlite3";
import { filingIndexUrl } from "../sec/links.ts";
import { parseF13InfoTable, parseF13Primary, type F13Holding, type F13Row } from "../sec/f13-parser.ts";
import { saveFilerParseError } from "../store/filings.ts";
import { resolveCusips, type ResolveCounts } from "./cusip.ts";
import { refreshF13 } from "./f13-changes.ts";
import { recomputeLatest13f } from "./latest13f.ts";
import { padCik } from "./match.ts";

export interface F13Input {
  accession: string;
  /** The followed filer CIK whose submissions list carried the filing. */
  filerCik: string;
  investorId: number;
  filedAt: string;
  primaryXml: string;
  /** The information table; null for a NEW HOLDINGS amendment (never fetched) or when it could not be found. */
  infoTableXml: string | null;
}

export type F13Result =
  | { status: "duplicate" }
  | { status: "parse_error"; error: string }
  | ({ status: "stored"; f13FilingId: number; applied: boolean; isLatest: boolean } & ResolveCounts);

const seen = (db: Database.Database, accession: string) =>
  db.prepare("SELECT 1 FROM f13_filing WHERE accession_no = ?").get(accession) !== undefined ||
  db.prepare("SELECT 1 FROM filer_parse_error WHERE accession_no = ?").get(accession) !== undefined;

/**
 * Store one 13F-HR or 13F-HR/A of a followed filer. A surprise is a `filer_parse_error` and the poll goes on. Nothing
 * here sends or queues an alert: a 13F never alerts.
 * - Original and RESTATEMENT: applied. A RESTATEMENT replaces the period (the latest-filed applied filing of the period wins).
 * - NEW HOLDINGS: stored with `applied = 0`, no rows, never merged (B4).
 * - Every information-table row is stored (`f13_holding`, with put/call and SH/PRN); `row_count` and `total_value_usd` count
 *   the holdings only. Older periods' rows are kept.
 * - `is_latest` is decided per investor (`latest13f.ts`): the newest period across its filers, every filer's newest
 *   applied filing at that period. A late amendment of an older period never becomes latest.
 */
export function ingestF13Filing(db: Database.Database, input: F13Input, now: Date): F13Result {
  if (seen(db, input.accession)) return { status: "duplicate" };
  const filerCik = padCik(input.filerCik);
  const fail = (error: string): F13Result => {
    saveFilerParseError(db, input.accession, filerCik, input.filedAt, error);
    return { status: "parse_error", error };
  };
  const primary = parseF13Primary(input.primaryXml);
  if (!primary.ok) return fail(primary.error);
  const p = primary.primary;

  let holdings: F13Holding[] = [];
  let rows: F13Row[] = [];
  let warning: string | null = null;
  const applied = p.amendmentType !== "NEW HOLDINGS";
  if (applied) {
    if (input.infoTableXml === null) return fail("no_info_table");
    const table = parseF13InfoTable(input.infoTableXml);
    if (!table.ok) return fail(table.error);
    holdings = table.table.holdings;
    rows = table.table.rows;
    const unknown = table.table.unknownPutCallRows;
    if (unknown > 0) warning = `${unknown} row${unknown === 1 ? "" : "s"} with unknown putCall skipped`;
  }

  return db.transaction((): F13Result => {
    const total = applied ? holdings.reduce((n, h) => n.plus(h.valueUsd), new Decimal(0)).toFixed(0) : p.tableValueTotal;
    const id = Number(
      db
        .prepare(
          `INSERT INTO f13_filing
             (accession_no, investor_id, filer_cik, period_of_report, filed_at, amendment_type, amendment_no, applied, is_latest, total_value_usd, row_count, parse_warning, doc_url, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?)`,
        )
        .run(
          input.accession, input.investorId, filerCik, p.period, input.filedAt, p.amendmentType, p.amendmentNo, +applied, total,
          applied ? holdings.length : (p.tableEntryTotal ?? 0), warning, filingIndexUrl(filerCik, input.accession), now.toISOString(),
        ).lastInsertRowid,
    );
    const insert = db.prepare(
      "INSERT INTO f13_holding (f13_filing_id, cusip, cusip6, name_of_issuer, title_of_class, value_usd, shares, put_call, ssh_prn_type) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    // Every row is stored (put/call and PRN too); only the holdings count (total, row_count, CUSIP resolution).
    for (const r of rows) insert.run(id, r.cusip, r.cusip6, r.nameOfIssuer, r.titleOfClass, r.valueUsd, r.shares, r.putCall, r.sshPrnType);

    const latest = recomputeLatest13f(db, input.investorId);
    const isLatest = latest.includes(id);
    const counts = isLatest ? resolveCusips(db, holdings, now) : { resolved: 0, unresolved: 0 };
    // Positions and changes of this period (and the quarter after it) only (after the CUSIP resolution, so issuer_cik is as fresh as it gets). Nothing else:
    // a backfilled older period changes no latest flag, no alert and no cursor.
    refreshF13(db, input.investorId, p.period);
    return { status: "stored", f13FilingId: id, applied, isLatest, ...counts };
  })();
}
