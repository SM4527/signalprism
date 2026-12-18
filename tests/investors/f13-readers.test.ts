import { describe, expect, it } from "vitest";
import { dismissCusip } from "@/lib/investors/admin";
import { previewPin, setManualCusip, unresolvedCusips } from "@/lib/investors/cusip";
import { ingestF13Filing } from "@/lib/investors/f13-ingest";
import { superinvestorBasis } from "@/lib/investors/superinvestor";
import { getInvestor, investorsForIssuer, listInvestors, listUnresolvedCusips } from "@/lib/queries/investors";
import { storeTickerMap } from "@/lib/sec/ticker-map";
import { ACTIVIST_CIK, f13Xml, investorId, notifications, setupInvestorDb, type Db } from "./helpers";

const NOW = new Date("2026-11-26T15:00:00Z");
const ACME = "0009000001";
const TICKERS = JSON.stringify({
  "0": { cik_str: 9000002, ticker: "BFLD", title: "Bluefield Energy Inc" },
  "1": { cik_str: 9000001, ticker: "ACMR", title: "Acme Robotics Corp" },
});

const row = (name: string, cusip: string, value: string, shares: string, type: string, putCall?: string) =>
  `<infoTable><nameOfIssuer>${name}</nameOfIssuer><titleOfClass>COM</titleOfClass><cusip>${cusip}</cusip><value>${value}</value>` +
  `<shrsOrPrnAmt><sshPrnamt>${shares}</sshPrnamt><sshPrnamtType>${type}</sshPrnamtType></shrsOrPrnAmt>${putCall ? `<putCall>${putCall}</putCall>` : ""}` +
  `<investmentDiscretion>SOLE</investmentDiscretion><votingAuthority><Sole>${shares}</Sole><Shared>0</Shared><None>0</None></votingAuthority></infoTable>`;

/** The mixed fixture's table with extra rows appended. */
const table = (...extra: string[]) => f13Xml("synthetic_hr_mixed", "infotable.xml").replace("</informationTable>", `${extra.join("")}</informationTable>`);

function setup() {
  const db = setupInvestorDb();
  storeTickerMap(db, TICKERS, NOW);
  return db;
}
function put(db: Db, accession: string, filedAt: string, period: string, infoTableXml = f13Xml("synthetic_hr_mixed", "infotable.xml")) {
  const sub = (x: string) => x.replace(/\d{2}-\d{2}-\d{4}/g, period);
  return ingestF13Filing(db, { accession, filerCik: ACTIVIST_CIK, investorId: investorId(db), filedAt, primaryXml: sub(f13Xml("synthetic_hr_mixed", "primary_doc.xml")), infoTableXml: sub(infoTableXml) }, NOW);
}

/** Everything the readers show, as plain data: Investor page, list, Ticker cards, unresolved lists, badge basis, latest flags. */
function readers(db: Db) {
  const issuers = db.prepare("SELECT DISTINCT issuer_cik FROM cusip_map ORDER BY issuer_cik").pluck().all() as string[];
  return {
    detail: getInvestor(db, "sample-activist"),
    list: listInvestors(db),
    cards: issuers.map((c) => investorsForIssuer(db, c)),
    unresolved: unresolvedCusips(db, ACTIVIST_CIK),
    unresolvedAll: listUnresolvedCusips(db, { includeDismissed: true }),
    basis: issuers.map((c) => superinvestorBasis(db, c, "2026-11-01")),
    latest: db.prepare("SELECT accession_no, is_latest FROM f13_filing ORDER BY accession_no").all().filter((f) => (f as { is_latest: number }).is_latest === 1),
  };
}

describe("backfilling an older period changes no reader output", () => {
  it("Q3 ingested, then Q2 (with a CUSIP Q3 no longer holds): Investor page, list, Ticker card, unresolved list and badge are identical", () => {
    const db = setup();
    put(db, "F-3", "2026-11-14", "09-30-2026");
    const before = readers(db);
    expect(before.detail?.f13?.period).toBe("2026-09-30");
    put(db, "F-2", "2026-08-14", "06-30-2026", table(row("EXITED CORP", "0EX1T0001", "800000", "80000", "SH"), row("BLUEFIELD ENERGY INC", "096710107", "100", "1", "SH", "Call")));
    expect(db.prepare("SELECT count(*) FROM f13_filing WHERE period_of_report = '2026-06-30'").pluck().get()).toBe(1);
    expect(readers(db)).toEqual(before);
  });

  it("the same holds when the older period arrives first and the newer one second (flags settle the same way)", () => {
    const a = setup();
    put(a, "F-2", "2026-08-14", "06-30-2026");
    put(a, "F-3", "2026-11-14", "09-30-2026");
    const b = setup();
    put(b, "F-3", "2026-11-14", "09-30-2026");
    put(b, "F-2", "2026-08-14", "06-30-2026");
    expect(readers(a)).toEqual(readers(b));
  });
});

describe("put/call and PRN rows never reach a reader", () => {
  const OPT = "0PT0NLY01";
  const setupOptions = () => {
    const db = setup();
    put(db, "F-3", "2026-11-14", "09-30-2026", table(row("OPTIONS ONLY INC", OPT, "700000", "70000", "SH", "Put"), row("NOTE ONLY INC", "0N0TE0001", "600000", "60000", "PRN")));
    return db;
  };

  it("an option-only or PRN-only CUSIP is not on the unresolved list, the Investor page or the holding count", () => {
    const db = setupOptions();
    const base = setup();
    put(base, "F-3", "2026-11-14", "09-30-2026");
    expect(unresolvedCusips(db, ACTIVIST_CIK).map((u) => u.cusip)).toEqual(unresolvedCusips(base, ACTIVIST_CIK).map((u) => u.cusip));
    expect(unresolvedCusips(db, ACTIVIST_CIK).map((u) => u.cusip)).not.toContain(OPT);
    expect(listUnresolvedCusips(db, { includeDismissed: true }).map((u) => u.cusip)).not.toContain(OPT);
    const f13 = getInvestor(db, "sample-activist")!.f13!;
    expect(f13.holdings.map((h) => h.cusip)).not.toContain(OPT);
    expect(f13.holdingCount).toBe(getInvestor(base, "sample-activist")!.f13!.holdingCount);
    expect(f13.totalValueUsd).toBe("4950000");
    expect(db.prepare("SELECT count(*) FROM f13_holding WHERE cusip = ?").pluck().get(OPT)).toBe(1); // stored, just never read
  });

  it("previewPin does not take its 13F name from an option-only row", () => {
    const db = setupOptions();
    expect(previewPin(db, OPT, "ACMR")).toMatchObject({ f13Name: null, match: true });
    expect(previewPin(db, "096710107", "BFLD")).toMatchObject({ f13Name: "BLUEFIELD ENERGY INC", match: true });
  });

  it("a CUSIP pinned to an issuer gives no badge and no Ticker card entry when only options or notes hold it", () => {
    const db = setupOptions();
    expect(setManualCusip(db, OPT, "ACMR", NOW)).toBe(true);
    expect(superinvestorBasis(db, ACME, "2026-11-01")).toEqual([]);
    expect(investorsForIssuer(db, ACME)).toEqual([]);
    expect(setManualCusip(db, "096710107", "BFLD", NOW)).toBe(true);
    expect(superinvestorBasis(db, "0009000002", "2026-11-01")).toHaveLength(1);
    expect(investorsForIssuer(db, "0009000002")[0].f13).toMatchObject({ period: "2026-09-30", shares: "125000", valueUsd: "2500000" });
  });
});

describe("the unresolved list stays current-period only and honours Dismiss", () => {
  it("a dismissed CUSIP stays hidden after an older period is stored, and a CUSIP only an older period holds never appears", () => {
    const db = setup();
    put(db, "F-3", "2026-11-14", "09-30-2026");
    const first = unresolvedCusips(db, ACTIVIST_CIK)[0];
    expect(first).toBeDefined();
    dismissCusip(db, first.cusip6, NOW);
    const visible = () => listUnresolvedCusips(db).map((u) => u.cusip6);
    expect(visible()).not.toContain(first.cusip6);
    const shown = visible();
    put(db, "F-2", "2026-08-14", "06-30-2026", table(row("EXITED CORP", "0EX1T0001", "800000", "80000", "SH")));
    expect(visible()).toEqual(shown);
    expect(listUnresolvedCusips(db, { includeDismissed: true }).map((u) => u.cusip)).not.toContain("0EX1T0001");
    expect(unresolvedCusips(db, ACTIVIST_CIK).map((u) => u.cusip)).not.toContain("0EX1T0001");
    expect(listUnresolvedCusips(db, { includeDismissed: true }).find((u) => u.cusip6 === first.cusip6)).toMatchObject({ dismissed: true, period: "2026-09-30" });
  });
});

describe("ingesting an older period (what backfill:13f does) touches only the stored 13F rows", () => {
  it("no notification_log row, no filer_cursor or filer_filing_deferred change, no stake or signal change", () => {
    const db = setup();
    put(db, "F-3", "2026-11-14", "09-30-2026");
    const snap = () => ({
      cursors: db.prepare("SELECT * FROM filer_cursor ORDER BY filer_cik").all(),
      deferred: db.prepare("SELECT * FROM filer_filing_deferred ORDER BY accession_no").all(),
      stakes: db.prepare("SELECT count(*) FROM stake_filing").pluck().get(),
      signals: db.prepare("SELECT id, score, superinvestor_json FROM signal ORDER BY id").all(),
      cusipMap: db.prepare("SELECT cusip6, issuer_cik, source FROM cusip_map ORDER BY cusip6").all(),
    });
    const before = snap();
    const r = put(db, "F-2", "2026-08-14", "06-30-2026");
    expect(r).toMatchObject({ status: "stored", applied: true, isLatest: false });
    expect(snap()).toEqual(before);
    expect(notifications(db)).toEqual([]);
  });
});
