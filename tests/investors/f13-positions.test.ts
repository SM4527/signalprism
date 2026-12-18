import { describe, expect, it } from "vitest";
import { ingestF13Filing } from "@/lib/investors/f13-ingest";
import { recomputeF13Positions } from "@/lib/investors/f13-positions";
import { storeTickerMap } from "@/lib/sec/ticker-map";
import { ACTIVIST_CIK, f13Xml, investorId, setupInvestorDb, type Db } from "./helpers";

const NOW = new Date("2026-11-26T15:00:00Z");
const SECOND = "0009999002";
const TICKERS = JSON.stringify({ "0": { cik_str: 9000002, ticker: "BFLD", title: "Bluefield Energy Inc" } });

function setup() {
  const db = setupInvestorDb();
  storeTickerMap(db, TICKERS, NOW);
  db.prepare("INSERT INTO investor_filer (investor_id, filer_cik, label) VALUES (?, ?, 'Second filer')").run(investorId(db), SECOND);
  return db;
}
/** Ingest a synthetic 13F for one filer, optionally with the period (MM-DD-YYYY) replaced. */
function put(db: Db, dir: string, accession: string, filedAt: string, opts: { filer?: string; period?: string } = {}) {
  const sub = (x: string) => (opts.period ? x.replace(/\d{2}-\d{2}-\d{4}/g, opts.period) : x);
  return ingestF13Filing(
    db,
    { accession, filerCik: opts.filer ?? ACTIVIST_CIK, investorId: investorId(db), filedAt, primaryXml: sub(f13Xml(dir, "primary_doc.xml")), infoTableXml: sub(f13Xml(dir, "infotable.xml")) },
    NOW,
  );
}
const positions = (db: Db, period = "2026-09-30") =>
  db.prepare("SELECT cusip, shares, value_usd AS value, pct_of_portfolio AS pct, issuer_cik AS issuer, sources_json AS src FROM f13_position WHERE investor_id = ? AND period = ? ORDER BY cusip").all(investorId(db), period) as {
    cusip: string; shares: string; value: string; pct: string; issuer: string | null; src: string;
  }[];
const period = (db: Db, p = "2026-09-30") => db.prepare("SELECT total_value_usd AS total, version, status FROM f13_period WHERE investor_id = ? AND period = ?").get(investorId(db), p);

describe("f13_position", () => {
  it("holds the holdings only: put and PRN rows never enter, % of portfolio sums over holdings", () => {
    const db = setup();
    put(db, "synthetic_hr_mixed", "F-1", "2026-11-14");
    const rows = positions(db);
    expect(rows.map((r) => r.cusip)).toEqual(["096710107", "247301100", "828806109", "90000A101", "98999X104"]); // no 300000AB1 (PRN)
    expect(rows.find((r) => r.cusip === "096710107")).toMatchObject({ shares: "125000", value: "2500000", pct: "50.5051", issuer: "0009000002", src: '{"accessions":["F-1"]}' });
    expect(period(db)).toEqual({ total: "4950000", version: 1, status: "no_previous" });
  });

  it("sums per CUSIP across the investor's filers; percentages are of the summed book", () => {
    const db = setup();
    put(db, "synthetic_hr_mixed", "F-1", "2026-11-14");
    put(db, "synthetic_hr_mixed", "F-2", "2026-11-15", { filer: SECOND });
    expect(positions(db).find((r) => r.cusip === "096710107")).toMatchObject({ shares: "250000", value: "5000000", pct: "50.5051", src: '{"accessions":["F-1","F-2"]}' });
    expect(period(db)).toMatchObject({ total: "9900000" });
  });

  it("a combined report is used alone: the filer it includes is not summed again", () => {
    const db = setup();
    put(db, "synthetic_hr_mixed", "F-1", "2026-11-14");
    db.prepare("UPDATE f13_filing SET other_managers_json = ? WHERE accession_no = 'F-1'").run(JSON.stringify({ cover: [], included: [{ name: "Second filer", fileNumber: "028-1", cik: "0009999002" }] }));
    put(db, "synthetic_hr_mixed", "F-2", "2026-11-15", { filer: SECOND });
    const bfld = positions(db).find((r) => r.cusip === "096710107");
    expect(bfld).toMatchObject({ shares: "125000", value: "2500000", src: '{"accessions":["F-1"],"combined":true}' });
    expect(period(db)).toMatchObject({ total: "4950000" });
  });

  it("each period has its own positions and an older period is kept", () => {
    const db = setup();
    put(db, "synthetic_hr_older_period", "F-0", "2026-08-14");
    put(db, "synthetic_hr_mixed", "F-1", "2026-11-14");
    expect(positions(db, "2026-06-30").length).toBeGreaterThan(0);
    expect(positions(db, "2026-09-30")).toHaveLength(5);
    expect((db.prepare("SELECT period FROM f13_period ORDER BY period").pluck().all())).toEqual(["2026-06-30", "2026-09-30"]);
  });

  it("a RESTATEMENT replaces the filer's report for the period", () => {
    const db = setup();
    put(db, "synthetic_hr_mixed", "F-1", "2026-11-14");
    put(db, "synthetic_hra_restatement", "F-2", "2026-11-20");
    expect(positions(db).find((r) => r.cusip === "096710107")).toMatchObject({ shares: "150000", value: "3000000", src: '{"accessions":["F-2"]}' });
    expect(period(db)).toMatchObject({ version: 2 });
  });

  it("an unapplied NEW HOLDINGS adds nothing", () => {
    const db = setup();
    put(db, "synthetic_hr_mixed", "F-1", "2026-11-14");
    const before = positions(db);
    ingestF13Filing(db, { accession: "F-3", filerCik: ACTIVIST_CIK, investorId: investorId(db), filedAt: "2026-11-21", primaryXml: f13Xml("synthetic_hra_new_holdings", "primary_doc.xml"), infoTableXml: null }, NOW);
    expect(positions(db)).toEqual(before);
  });

  it("recompute is idempotent: same rows, same version, however often it runs", () => {
    const db = setup();
    put(db, "synthetic_hr_mixed", "F-1", "2026-11-14");
    const rows = positions(db);
    for (let i = 0; i < 3; i++) recomputeF13Positions(db, investorId(db));
    recomputeF13Positions(db, investorId(db), "2026-09-30");
    expect(positions(db)).toEqual(rows);
    expect(period(db)).toMatchObject({ version: 1, total: "4950000" });
  });

  it("a removed filer's report leaves the sums; a period with no report left loses its rows", () => {
    const db = setup();
    put(db, "synthetic_hr_mixed", "F-1", "2026-11-14");
    put(db, "synthetic_hr_mixed", "F-2", "2026-11-15", { filer: SECOND });
    db.prepare("DELETE FROM investor_filer WHERE filer_cik = ?").run(SECOND);
    recomputeF13Positions(db, investorId(db));
    expect(period(db)).toMatchObject({ total: "4950000" });
    db.prepare("DELETE FROM investor_filer WHERE filer_cik = ?").run(ACTIVIST_CIK);
    recomputeF13Positions(db, investorId(db));
    expect(positions(db)).toEqual([]);
    expect(period(db)).toBeUndefined();
  });

  it("never touches notification_log", () => {
    const db = setup();
    put(db, "synthetic_hr_mixed", "F-1", "2026-11-14");
    expect(db.prepare("SELECT count(*) FROM notification_log").pluck().get()).toBe(0);
  });
});
