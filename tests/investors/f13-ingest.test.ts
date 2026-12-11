import { describe, expect, it } from "vitest";
import { ingestF13Filing } from "@/lib/investors/f13-ingest";
import { storeTickerMap } from "@/lib/sec/ticker-map";
import { ACTIVIST_CIK, f13Xml, investorId, notifications, setupInvestorDb, type Db } from "./helpers";

const NOW = new Date("2026-11-26T15:00:00Z");
const TICKERS = JSON.stringify({
  "0": { cik_str: 9000002, ticker: "BFLD", title: "Bluefield Energy Inc" },
  "1": { cik_str: 9000001, ticker: "ACMR", title: "Acme Robotics Corp" },
  "2": { cik_str: 9700041, ticker: "TWNA", title: "Twinname Industries Inc" },
  "3": { cik_str: 9700042, ticker: "TWNB", title: "Twinname Industries Corp" },
});

function setup() {
  const db = setupInvestorDb();
  storeTickerMap(db, TICKERS, NOW);
  return db;
}

/** Ingest a synthetic or real 13F folder, optionally with the period (MM-DD-YYYY) replaced. */
function put(db: Db, dir: string, accession: string, filedAt: string, period?: string, withTable = true) {
  const sub = (x: string) => (period ? x.replace(/\d{2}-\d{2}-\d{4}/g, period) : x);
  return ingestF13Filing(
    db,
    { accession, filerCik: ACTIVIST_CIK, investorId: investorId(db), filedAt, primaryXml: sub(f13Xml(dir, "primary_doc.xml")), infoTableXml: withTable ? sub(f13Xml(dir, "infotable.xml")) : null },
    NOW,
  );
}
const filings = (db: Db) => db.prepare("SELECT accession_no AS a, period_of_report AS period, amendment_type AS type, applied, is_latest AS latest, row_count AS rows, total_value_usd AS total FROM f13_filing ORDER BY id").all();
const holdings = (db: Db, accession: string) =>
  db.prepare("SELECT h.cusip, h.value_usd AS value, h.shares FROM f13_holding h JOIN f13_filing f ON f.id = h.f13_filing_id WHERE f.accession_no = ? ORDER BY h.cusip").all(accession);

describe("storing a 13F", () => {
  it("stores the aggregated holdings of an original and makes it the latest", () => {
    const db = setup();
    const r = put(db, "synthetic_hr_mixed", "F-1", "2026-11-14");
    expect(r).toMatchObject({ status: "stored", applied: true, isLatest: true });
    expect(filings(db)).toEqual([{ a: "F-1", period: "2026-09-30", type: null, applied: 1, latest: 1, rows: 5, total: "4950000" }]);
    expect(holdings(db, "F-1").find((h) => (h as { cusip: string }).cusip === "096710107")).toEqual({ cusip: "096710107", value: "2500000", shares: "125000" });
  });

  it("is idempotent on the accession and never touches notification_log", () => {
    const db = setup();
    put(db, "synthetic_hr_mixed", "F-1", "2026-11-14");
    expect(put(db, "synthetic_hr_mixed", "F-1", "2026-11-14")).toEqual({ status: "duplicate" });
    expect(db.prepare("SELECT count(*) FROM f13_filing").pluck().get()).toBe(1);
    expect(notifications(db)).toEqual([]);
  });

  it("a RESTATEMENT replaces the period: it becomes the latest and the original's holdings are gone", () => {
    const db = setup();
    put(db, "synthetic_hr_mixed", "F-1", "2026-11-14");
    expect(put(db, "synthetic_hra_restatement", "F-2", "2026-11-20")).toMatchObject({ status: "stored", applied: true, isLatest: true });
    expect(filings(db).map((f) => [(f as { a: string }).a, (f as { latest: number }).latest])).toEqual([["F-1", 0], ["F-2", 1]]);
    expect(holdings(db, "F-1")).toEqual([]);
    expect(holdings(db, "F-2").find((h) => (h as { cusip: string }).cusip === "096710107")).toEqual({ cusip: "096710107", value: "3000000", shares: "150000" });
    expect(notifications(db)).toEqual([]);
  });

  it("NEW HOLDINGS is stored with applied = 0: no holdings, never latest, never merged", () => {
    const db = setup();
    put(db, "synthetic_hr_mixed", "F-1", "2026-11-14");
    const r = put(db, "synthetic_hra_new_holdings", "F-3", "2026-11-21", undefined, false);
    expect(r).toMatchObject({ status: "stored", applied: false, isLatest: false });
    expect(filings(db)).toEqual([
      expect.objectContaining({ a: "F-1", latest: 1, applied: 1 }),
      { a: "F-3", period: "2026-09-30", type: "NEW HOLDINGS", applied: 0, latest: 0, rows: 1, total: "410000" },
    ]);
    expect(holdings(db, "F-3")).toEqual([]);
    expect(holdings(db, "F-1")).toHaveLength(5); // untouched
  });

  it("NEW HOLDINGS alone never becomes the latest", () => {
    const db = setup();
    put(db, "synthetic_hra_new_holdings", "F-3", "2026-11-21", undefined, false);
    expect(filings(db)).toEqual([expect.objectContaining({ applied: 0, latest: 0 })]);
  });

  it("the latest period wins: a newer period replaces it and prunes the older holdings (filing rows stay)", () => {
    const db = setup();
    put(db, "synthetic_hr_older_period", "F-0", "2026-08-14");
    expect(db.prepare("SELECT count(*) FROM f13_holding").pluck().get()).toBe(2);
    put(db, "synthetic_hr_mixed", "F-1", "2026-11-14");
    expect(filings(db).map((f) => [(f as { a: string }).a, (f as { latest: number }).latest])).toEqual([["F-0", 0], ["F-1", 1]]);
    expect(holdings(db, "F-0")).toEqual([]);
  });

  it("a late filing of an older period never becomes the latest and leaves no holdings", () => {
    const db = setup();
    put(db, "synthetic_hr_mixed", "F-1", "2026-11-14");
    const r = put(db, "synthetic_hr_older_period", "F-0", "2026-11-22");
    expect(r).toMatchObject({ status: "stored", applied: true, isLatest: false, resolved: 0, unresolved: 0 });
    expect(filings(db).map((f) => (f as { latest: number }).latest)).toEqual([1, 0]);
    expect(holdings(db, "F-0")).toEqual([]);
  });

  it("each filer CIK has its own latest", () => {
    const db = setup();
    put(db, "synthetic_hr_mixed", "F-1", "2026-11-14");
    ingestF13Filing(db, { accession: "F-9", filerCik: "0009999002", investorId: investorId(db), filedAt: "2026-11-15", primaryXml: f13Xml("synthetic_hr_older_period", "primary_doc.xml"), infoTableXml: f13Xml("synthetic_hr_older_period", "infotable.xml") }, NOW);
    expect(db.prepare("SELECT filer_cik, accession_no FROM f13_filing WHERE is_latest = 1 ORDER BY accession_no").all()).toEqual([
      { filer_cik: ACTIVIST_CIK, accession_no: "F-1" },
      { filer_cik: "0009999002", accession_no: "F-9" },
    ]);
  });

  it("the real 13F-HR and the real NEW HOLDINGS amendment ingest", () => {
    const db = setup();
    expect(put(db, "0001172661-26-002336", "R-1", "2026-05-15")).toMatchObject({ status: "stored", applied: true, isLatest: true });
    expect(put(db, "0001172661-25-001497", "R-2", "2025-04-16", undefined, false)).toMatchObject({ status: "stored", applied: false, isLatest: false });
    expect(filings(db)).toEqual([
      { a: "R-1", period: "2026-03-31", type: null, applied: 1, latest: 1, rows: 11, total: "13714299861" },
      { a: "R-2", period: "2024-12-31", type: "NEW HOLDINGS", applied: 0, latest: 0, rows: 1, total: "46533105" },
    ]);
  });
});

describe("parse errors", () => {
  it.each([
    ["synthetic_malformed_primary", "malformed_xml", true],
    ["synthetic_malformed_infotable", "malformed_xml", true],
    ["synthetic_hr_bad_value", "number", true],
    ["synthetic_hr_bad_cusip", "cusip", true],
    ["synthetic_hra_bad_type", "amendment_type", true],
    ["synthetic_hr_pre2023", "period_too_old", true],
    ["synthetic_hr_mixed", "no_info_table", false],
  ])("%s becomes filer_parse_error %s and stores no filing", (dir, error, withTable) => {
    const db = setup();
    expect(put(db, dir, "E-1", "2026-11-14", undefined, withTable)).toEqual({ status: "parse_error", error });
    expect(db.prepare("SELECT count(*) FROM f13_filing").pluck().get()).toBe(0);
    expect(db.prepare("SELECT error, investor_id FROM filer_parse_error WHERE accession_no = 'E-1'").get()).toEqual({ error, investor_id: investorId(db) });
    expect(put(db, dir, "E-1", "2026-11-14", undefined, withTable)).toEqual({ status: "duplicate" });
  });

  it("a parse error leaves the stored latest as it was", () => {
    const db = setup();
    put(db, "synthetic_hr_mixed", "F-1", "2026-11-14");
    put(db, "synthetic_malformed_infotable", "E-1", "2026-11-20");
    expect(filings(db)).toEqual([expect.objectContaining({ a: "F-1", latest: 1 })]);
    expect(holdings(db, "F-1")).toHaveLength(5);
  });
});
