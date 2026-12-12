import { describe, expect, it } from "vitest";
import { PinMismatch, dismissCusip, pinCusip, undismissCusip } from "@/lib/investors/admin";
import { FormError, FormRedirect, anchorOf, redirectWithMessage } from "@/lib/form-action";
import { ingestF13Filing } from "@/lib/investors/f13-ingest";
import { investorStatus, listUnresolvedCusips } from "@/lib/queries/investors";
import { storeTickerMap } from "@/lib/sec/ticker-map";
import { ACTIVIST_CIK, f13Xml, investorId, setupInvestorDb, type Db } from "./helpers";

const NOW = new Date("2026-11-26T15:00:00Z");
const TICKERS = JSON.stringify({
  "0": { cik_str: 9000001, ticker: "ACMR", title: "Acme Robotics Corp" },
  "1": { cik_str: 9700041, ticker: "TWNA", title: "Twinname Industries Inc" },
  "2": { cik_str: 9700042, ticker: "TWNB", title: "Twinname Industries Corp" },
});

function setup() {
  const db = setupInvestorDb();
  storeTickerMap(db, TICKERS, NOW);
  put(db, "F-1", "2026-11-14", "09-30-2026");
  return db;
}
function put(db: Db, accession: string, filedAt: string, period: string) {
  const sub = (x: string) => x.replace(/\d{2}-\d{2}-\d{4}/g, period);
  return ingestF13Filing(db, { accession, filerCik: ACTIVIST_CIK, investorId: investorId(db), filedAt, primaryXml: sub(f13Xml("synthetic_hr_mixed", "primary_doc.xml")), infoTableXml: sub(f13Xml("synthetic_hr_mixed", "infotable.xml")) }, NOW);
}
const mapRow = (db: Db, c6: string) => db.prepare("SELECT ticker, source, confirmed FROM cusip_map WHERE cusip6 = ?").get(c6);

describe("name check on Pin and Override", () => {
  it("a matching SEC name saves in one step and says what it linked", () => {
    const db = setup();
    const p = pinCusip(db, "90000A101", "TWNA", NOW);
    expect(p).toMatchObject({ ticker: "TWNA", cik: "0009700041", secName: "Twinname Industries Inc", f13Name: "TWINNAME INDUSTRIES INC", match: true });
    expect(mapRow(db, "90000A")).toEqual({ ticker: "TWNA", source: "manual", confirmed: 1 });
  });

  it("a different company name saves nothing until it is confirmed", () => {
    const db = setup();
    let err: unknown;
    try { pinCusip(db, "90000A101", "ACMR", NOW); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(PinMismatch);
    expect((err as PinMismatch).preview).toMatchObject({ ticker: "ACMR", secName: "Acme Robotics Corp", f13Name: "TWINNAME INDUSTRIES INC", match: false });
    expect(mapRow(db, "90000A")).toBeUndefined();
    pinCusip(db, "90000A101", "ACMR", NOW, { confirm: true });
    expect(mapRow(db, "90000A")).toEqual({ ticker: "ACMR", source: "manual", confirmed: 1 });
  });

  it("an unknown ticker says why", () => {
    const db = setup();
    expect(() => pinCusip(db, "90000A101", "SATS", NOW)).toThrow("\"SATS\" is not in SEC's current ticker list (delisted, renamed or a fund?)");
    expect(mapRow(db, "90000A")).toBeUndefined();
  });
});

describe("dismissing an unresolved CUSIP", () => {
  it("hides it (every holder) and from the status count, and Undo brings it back", () => {
    const db = setup();
    const before = listUnresolvedCusips(db).map((u) => u.cusip6);
    expect(before).toContain("98999X");
    dismissCusip(db, "98999X104", NOW);
    expect(listUnresolvedCusips(db).map((u) => u.cusip6)).not.toContain("98999X");
    expect(investorStatus(db).unresolvedCusips).toBe(before.length - 1);
    expect(listUnresolvedCusips(db, { includeDismissed: true }).find((u) => u.cusip6 === "98999X")?.dismissed).toBe(true);
    undismissCusip(db, "98999X");
    expect(listUnresolvedCusips(db).map((u) => u.cusip6)).toContain("98999X");
  });

  it("comes back when a latest 13F with a newer period holds it again", () => {
    const db = setup();
    dismissCusip(db, "98999X", NOW);
    expect(listUnresolvedCusips(db).map((u) => u.cusip6)).not.toContain("98999X");
    put(db, "F-2", "2027-02-14", "12-31-2026");
    expect(listUnresolvedCusips(db).map((u) => u.cusip6)).toContain("98999X");
  });

  it("rejects a CUSIP that is not unresolved, and an undo with nothing dismissed", () => {
    const db = setup();
    expect(() => dismissCusip(db, "123456", NOW)).toThrow(FormError);
    expect(() => undismissCusip(db, "98999X")).toThrow(FormError);
  });
});

describe("redirects back to the section", () => {
  it("lands on the whitelisted anchor, and drops anything else", () => {
    expect(redirectWithMessage("/investors", "Done", "#unresolved").headers.get("location")).toBe("/investors?msg=Done#unresolved");
    expect(redirectWithMessage("/investors", "Done", "#investor-sample-activist").headers.get("location")).toBe("/investors?msg=Done#investor-sample-activist");
    expect(redirectWithMessage("/investors", "Done", "https://evil.example/").headers.get("location")).toBe("/investors?msg=Done");
    expect(redirectWithMessage("/investors", "Done", "#x\r\nSet-Cookie: a=b").headers.get("location")).toBe("/investors?msg=Done");
  });

  it("reads the return field only when it is one of the page's own anchors", () => {
    const f = (v: string) => { const d = new FormData(); d.set("return", v); return d; };
    expect(anchorOf(f("#name-matches"))).toBe("#name-matches");
    expect(anchorOf(f("//evil"), "#unresolved")).toBe("#unresolved");
    expect(anchorOf(f("#nope"))).toBe("");
  });

  it("FormRedirect carries its own location", () => {
    expect(new FormRedirect("/investors?pin=1#pin-confirm").location).toBe("/investors?pin=1#pin-confirm");
  });
});
