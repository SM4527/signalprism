import { describe, expect, it } from "vitest";
import { ingestF13Filing } from "@/lib/investors/f13-ingest";
import { investorsForIssuer } from "@/lib/queries/investors";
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
  db
    .prepare("SELECT h.cusip, h.value_usd AS value, h.shares FROM f13_holding h JOIN f13_filing f ON f.id = h.f13_filing_id WHERE f.accession_no = ? AND h.ssh_prn_type = 'SH' AND h.put_call IS NULL ORDER BY h.cusip")
    .all(accession);
/** Every stored row of a filing, put/call and PRN included. */
const allRows = (db: Db, accession: string) =>
  db.prepare("SELECT h.cusip, h.put_call AS putCall, h.ssh_prn_type AS type, h.shares FROM f13_holding h JOIN f13_filing f ON f.id = h.f13_filing_id WHERE f.accession_no = ? ORDER BY h.cusip, h.put_call, h.ssh_prn_type").all(accession);

describe("storing a 13F", () => {
  it("stores the aggregated holdings of an original and makes it the latest", () => {
    const db = setup();
    const r = put(db, "synthetic_hr_mixed", "F-1", "2026-11-14");
    expect(r).toMatchObject({ status: "stored", applied: true, isLatest: true });
    expect(filings(db)).toEqual([{ a: "F-1", period: "2026-09-30", type: null, applied: 1, latest: 1, rows: 5, total: "4950000" }]);
    expect(holdings(db, "F-1").find((h) => (h as { cusip: string }).cusip === "096710107")).toEqual({ cusip: "096710107", value: "2500000", shares: "125000" });
  });

  it("stores every row: the put and PRN rows too, with row_count and total_value_usd holdings-only", () => {
    const db = setup();
    put(db, "synthetic_hr_mixed", "F-1", "2026-11-14");
    expect(holdings(db, "F-1")).toHaveLength(5);
    const rows = allRows(db, "F-1") as { putCall: string | null; type: string }[];
    expect(rows).toHaveLength(7);
    expect(rows.filter((r) => r.putCall !== null || r.type !== "SH")).toHaveLength(2);
    expect(filings(db)).toEqual([expect.objectContaining({ rows: 5, total: "4950000" })]);
  });

  it("an unknown putCall row is skipped and recorded as a warning on the filing; the filing is stored", () => {
    const db = setup();
    const sub = (x: string) => x.replace("<putCall>Put</putCall>", "<putCall>Straddle</putCall>");
    const r = ingestF13Filing(
      db,
      { accession: "F-1", filerCik: ACTIVIST_CIK, investorId: investorId(db), filedAt: "2026-11-14", primaryXml: f13Xml("synthetic_hr_mixed", "primary_doc.xml"), infoTableXml: sub(f13Xml("synthetic_hr_mixed", "infotable.xml")) },
      NOW,
    );
    expect(r).toMatchObject({ status: "stored", applied: true, isLatest: true });
    expect(db.prepare("SELECT parse_warning FROM f13_filing WHERE accession_no = 'F-1'").pluck().get()).toBe("1 row with unknown putCall skipped");
    expect(holdings(db, "F-1")).toHaveLength(5);
    expect(allRows(db, "F-1")).toHaveLength(6); // 5 holdings + the PRN row
    expect(filings(db)).toEqual([expect.objectContaining({ rows: 5, total: "4950000" })]);
    put(db, "synthetic_hra_restatement", "F-2", "2026-11-20");
    expect(db.prepare("SELECT parse_warning FROM f13_filing WHERE accession_no = 'F-2'").pluck().get()).toBeNull();
    expect(db.prepare("SELECT count(*) FROM filer_parse_error").pluck().get()).toBe(0);
  });

  it("is idempotent on the accession and never touches notification_log", () => {
    const db = setup();
    put(db, "synthetic_hr_mixed", "F-1", "2026-11-14");
    expect(put(db, "synthetic_hr_mixed", "F-1", "2026-11-14")).toEqual({ status: "duplicate" });
    expect(db.prepare("SELECT count(*) FROM f13_filing").pluck().get()).toBe(1);
    expect(notifications(db)).toEqual([]);
  });

  it("a RESTATEMENT replaces the period: it becomes the latest and the original's rows stay stored", () => {
    const db = setup();
    put(db, "synthetic_hr_mixed", "F-1", "2026-11-14");
    expect(put(db, "synthetic_hra_restatement", "F-2", "2026-11-20")).toMatchObject({ status: "stored", applied: true, isLatest: true });
    expect(filings(db).map((f) => [(f as { a: string }).a, (f as { latest: number }).latest])).toEqual([["F-1", 0], ["F-2", 1]]);
    expect(holdings(db, "F-1")).toHaveLength(5);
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

  it("the latest period wins: a newer period becomes latest and the older period's rows are kept (no pruning)", () => {
    const db = setup();
    put(db, "synthetic_hr_older_period", "F-0", "2026-08-14");
    const before = allRows(db, "F-0");
    expect(before.length).toBeGreaterThan(0);
    put(db, "synthetic_hr_mixed", "F-1", "2026-11-14");
    expect(filings(db).map((f) => [(f as { a: string }).a, (f as { latest: number }).latest])).toEqual([["F-0", 0], ["F-1", 1]]);
    expect(allRows(db, "F-0")).toEqual(before);
  });

  it("a late filing of an older period never becomes the latest; its rows are stored", () => {
    const db = setup();
    put(db, "synthetic_hr_mixed", "F-1", "2026-11-14");
    const r = put(db, "synthetic_hr_older_period", "F-0", "2026-11-22");
    expect(r).toMatchObject({ status: "stored", applied: true, isLatest: false, resolved: 0, unresolved: 0 });
    expect(filings(db).map((f) => (f as { latest: number }).latest)).toEqual([1, 0]);
    expect(allRows(db, "F-0").length).toBeGreaterThan(0);
  });

  const second = (db: Db, dir: string, accession: string, filedAt: string, period?: string) => {
    db.prepare("INSERT OR IGNORE INTO investor_filer (investor_id, filer_cik, label) VALUES (?, '0009999002', 'Second filer')").run(investorId(db));
    const sub = (x: string) => (period ? x.replace(/\d{2}-\d{2}-\d{4}/g, period) : x);
    return ingestF13Filing(db, { accession, filerCik: "0009999002", investorId: investorId(db), filedAt, primaryXml: sub(f13Xml(dir, "primary_doc.xml")), infoTableXml: sub(f13Xml(dir, "infotable.xml")) }, NOW);
  };
  const latestAccessions = (db: Db) => db.prepare("SELECT accession_no FROM f13_filing WHERE is_latest = 1 ORDER BY accession_no").pluck().all();

  it("two filers at the same period are both latest", () => {
    const db = setup();
    put(db, "synthetic_hr_mixed", "F-1", "2026-11-14");
    second(db, "synthetic_hr_mixed", "F-9", "2026-11-15");
    expect(latestAccessions(db)).toEqual(["F-1", "F-9"]);
  });

  it("an older Q1 on one filer and a newer Q3 on another: only the Q3 is latest, and the Q1 keeps its holdings", () => {
    const db = setup();
    put(db, "synthetic_hr_mixed", "F-1", "2026-11-14", "03-31-2026");
    second(db, "synthetic_hr_mixed", "F-9", "2026-11-15", "09-30-2026");
    expect(latestAccessions(db)).toEqual(["F-9"]);
    expect(holdings(db, "F-1").length).toBeGreaterThan(0);
  });

  it("the Ticker card shows the new filer's Q3 shares once, not the old filer's Q1 added to them", () => {
    const db = setup();
    put(db, "synthetic_hr_mixed", "F-1", "2026-11-14", "03-31-2026");
    second(db, "synthetic_hr_mixed", "F-9", "2026-11-15", "09-30-2026");
    const cik = db.prepare("SELECT issuer_cik FROM cusip_map ORDER BY cusip6 LIMIT 1").pluck().get() as string;
    const alone = setup();
    second(alone, "synthetic_hr_mixed", "F-9", "2026-11-15", "09-30-2026");
    const card = investorsForIssuer(db, cik)[0].f13;
    expect(card).toEqual(investorsForIssuer(alone, cik)[0].f13);
    expect(card?.period).toBe("2026-09-30");
  });

  it("a newer period becomes current only when every expected filer has filed it; ties inside a filer take the newest filing", () => {
    const db = setup();
    second(db, "synthetic_hr_mixed", "F-9", "2026-11-15", "06-30-2026");
    put(db, "synthetic_hr_mixed", "F-1", "2026-11-16", "09-30-2026");
    // B4: the second filer filed Q2 so it is expected for Q3; it has not, and the grace is over (NOW is 2026-11-26), so Q3 is
    // `filer_missing` and the current period stays Q2.
    expect(latestAccessions(db)).toEqual(["F-9"]);
    second(db, "synthetic_hr_mixed", "F-8", "2026-11-17", "09-30-2026");
    expect(latestAccessions(db)).toEqual(["F-1", "F-8"]);
    put(db, "synthetic_hr_mixed", "F-2", "2026-11-20", "09-30-2026");
    expect(latestAccessions(db)).toEqual(["F-2", "F-8"]);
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
    // A recorded error is read again, not skipped as a duplicate; it stays one row.
    expect(put(db, dir, "E-1", "2026-11-14", undefined, withTable)).toEqual({ status: "parse_error", error });
    expect(db.prepare("SELECT count(*) FROM filer_parse_error").pluck().get()).toBe(1);
  });

  it("a parse error leaves the stored latest as it was", () => {
    const db = setup();
    put(db, "synthetic_hr_mixed", "F-1", "2026-11-14");
    put(db, "synthetic_malformed_infotable", "E-1", "2026-11-20");
    expect(filings(db)).toEqual([expect.objectContaining({ a: "F-1", latest: 1 })]);
    expect(holdings(db, "F-1")).toHaveLength(5);
  });
});
