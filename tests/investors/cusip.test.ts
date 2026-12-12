import { describe, expect, it } from "vitest";
import { normalizeIssuerName, resolveCusips, setManualCusip, unresolvedCusips } from "@/lib/investors/cusip";
import { ingestF13Filing } from "@/lib/investors/f13-ingest";
import { ingestStakeFiling } from "@/lib/investors/stake-ingest";
import { storeTickerMap } from "@/lib/sec/ticker-map";
import { ACTIVIST_CIK, f13Xml, investorId, setupInvestorDb } from "./helpers";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const NOW = new Date("2026-11-26T15:00:00Z");
const TICKERS = JSON.stringify({
  "0": { cik_str: 9000002, ticker: "BFLD", title: "Bluefield Energy Inc" },
  "1": { cik_str: 1018724, ticker: "AMZN", title: "Amazon.com Inc" },
  "2": { cik_str: 9700041, ticker: "TWNA", title: "Twinname Industries Inc" },
  "3": { cik_str: 9700042, ticker: "TWNB", title: "Twinname Industries Corp" },
  "4": { cik_str: 1652044, ticker: "GOOGL", title: "Alphabet Inc" },
  "5": { cik_str: 1652044, ticker: "GOOG", title: "Alphabet Inc" },
});
const setup = () => {
  const db = setupInvestorDb();
  storeTickerMap(db, TICKERS, NOW);
  return db;
};
const map = (db: ReturnType<typeof setup>) => db.prepare("SELECT cusip6, issuer_cik, ticker, source, confirmed FROM cusip_map ORDER BY cusip6").all();
const h = (cusip6: string, nameOfIssuer: string) => ({ cusip6, nameOfIssuer });

describe("normalizeIssuerName", () => {
  it.each([
    ["AMAZON COM INC", "AMAZON"],
    ["Amazon.com, Inc.", "AMAZON"],
    ["BLUEFIELD ENERGY INC", "BLUEFIELD ENERGY"],
    ["Hertz Global Holdings, Inc", "HERTZ GLOBAL"],
    ["HERTZ GLOBAL HLDGS INC", "HERTZ GLOBAL"],
    ["Procter & Gamble Co", "PROCTER AND GAMBLE"],
    ["PROCTER & GAMBLE CO", "PROCTER AND GAMBLE"],
    ["Brookfield Corporation Cl A", "BROOKFIELD"],
    ["BROOKFIELD CORP CLASS A", "BROOKFIELD"],
    ["Acme Robotics Ltd New", "ACME ROBOTICS"],
    ["Foo Limited PLC", "FOO"],
    ["HOLDINGS", "HOLDINGS"], // never reduced to nothing
    ["Inc", "INC"],
    ["Seaport Entertainment Group Inc", "SEAPORT ENTERTAINMENT GROUP"],
    ["SEAPORT ENTMT GROUP INC", "SEAPORT ENTMT GROUP"], // an abbreviation that is not on the list does not match: left unresolved
    ["Class A", "CLASS A"],
  ])("%s -> %s", (a, b) => expect(normalizeIssuerName(a)).toBe(b));
});

describe("name resolution (source 3)", () => {
  it("one issuer CIK: a name row, unconfirmed, at the 6-character level", () => {
    const db = setup();
    expect(resolveCusips(db, [h("096710", "BLUEFIELD ENERGY INC"), h("023135", "AMAZON COM INC")], NOW)).toEqual({ resolved: 2, unresolved: 0 });
    expect(map(db)).toEqual([
      { cusip6: "023135", issuer_cik: "0001018724", ticker: "AMZN", source: "name", confirmed: 0 },
      { cusip6: "096710", issuer_cik: "0009000002", ticker: "BFLD", source: "name", confirmed: 0 },
    ]);
  });

  it("two tickers of one issuer (share classes) are one match", () => {
    const db = setup();
    resolveCusips(db, [h("02079K", "ALPHABET INC")], NOW);
    expect(map(db)).toEqual([{ cusip6: "02079K", issuer_cik: "0001652044", ticker: "GOOG", source: "name", confirmed: 0 }]);
  });

  it("two issuers with the same normalized name are ambiguous: unresolved, no row", () => {
    const db = setup();
    expect(resolveCusips(db, [h("90000A", "TWINNAME INDUSTRIES INC")], NOW)).toEqual({ resolved: 0, unresolved: 1 });
    expect(map(db)).toEqual([]);
  });

  it("no match is unresolved and counted once per CUSIP6; an existing row is never touched", () => {
    const db = setup();
    db.prepare("INSERT INTO cusip_map (cusip6, issuer_cik, ticker, source, confirmed, updated_at) VALUES ('096710', '0000000042', 'ZZ', 'manual', 1, 't')").run();
    const counts = resolveCusips(db, [h("98999X", "ZZYZX UNLISTED LTD"), h("98999X", "ZZYZX UNLISTED LTD"), h("096710", "BLUEFIELD ENERGY INC")], NOW);
    expect(counts).toEqual({ resolved: 1, unresolved: 1 });
    expect(map(db)).toEqual([{ cusip6: "096710", issuer_cik: "0000000042", ticker: "ZZ", source: "manual", confirmed: 1 }]);
  });
});

describe("resolution order", () => {
  const stakeXml = readFileSync(join(process.cwd(), "tests", "fixtures", "sched13", "synthetic_13d_delta_orig.xml"), "utf8");

  it("a 13D/13G row (13dg, confirmed) beats a name guess for the same CUSIP and is kept afterwards", () => {
    const db = setup();
    db.prepare("INSERT INTO ticker_map (ticker, cik, name, updated_at) VALUES ('DLTF', '0000000001', 'Delta Fern Logistics Inc', 't')").run();
    resolveCusips(db, [h("247301", "DELTA FERN LOGISTICS INC")], NOW);
    expect(map(db)).toEqual([expect.objectContaining({ cusip6: "247301", issuer_cik: "0000000001", source: "name", confirmed: 0 })]);
    ingestStakeFiling(db, { accession: "S-1", filerCik: ACTIVIST_CIK, investorId: investorId(db), formType: "SCHEDULE 13D", filedAt: "2026-11-01", xml: stakeXml, historical: true }, NOW);
    expect(map(db)).toEqual([expect.objectContaining({ cusip6: "247301", issuer_cik: "0009700033", source: "13dg", confirmed: 1 })]);
    resolveCusips(db, [h("247301", "DELTA FERN LOGISTICS INC")], NOW);
    expect(map(db)[0]).toMatchObject({ issuer_cik: "0009700033", source: "13dg" });
  });

  it("a manual row beats both and a later 13D/13G does not overwrite it", () => {
    const db = setup();
    expect(setManualCusip(db, "247301100", "BFLD", NOW)).toBe(true);
    ingestStakeFiling(db, { accession: "S-1", filerCik: ACTIVIST_CIK, investorId: investorId(db), formType: "SCHEDULE 13D", filedAt: "2026-11-01", xml: stakeXml, historical: true }, NOW);
    expect(map(db)).toEqual([{ cusip6: "247301", issuer_cik: "0009000002", ticker: "BFLD", source: "manual", confirmed: 1 }]);
  });

  it("a manual row replaces a name guess, by ticker or by CIK; an unknown target changes nothing", () => {
    const db = setup();
    resolveCusips(db, [h("096710", "BLUEFIELD ENERGY INC")], NOW);
    expect(setManualCusip(db, "096710107", "amzn", NOW)).toBe(true);
    expect(map(db)).toEqual([{ cusip6: "096710", issuer_cik: "0001018724", ticker: "AMZN", source: "manual", confirmed: 1 }]);
    expect(setManualCusip(db, "096710107", "1652044", NOW)).toBe(true);
    expect(map(db)[0]).toMatchObject({ issuer_cik: "0001652044" });
    expect(setManualCusip(db, "096710107", "NOPE", NOW)).toBe(false);
    expect(setManualCusip(db, "123", "AMZN", NOW)).toBe(false);
    expect(map(db)[0]).toMatchObject({ issuer_cik: "0001652044" });
  });
});

describe("the latest 13F's resolution", () => {
  it("resolves what it can, lists the rest by name and CUSIP, and a manual pin removes it from the list", () => {
    const db = setup();
    const r = ingestF13Filing(db, { accession: "F-1", filerCik: ACTIVIST_CIK, investorId: investorId(db), filedAt: "2026-11-14", primaryXml: f13Xml("synthetic_hr_mixed", "primary_doc.xml"), infoTableXml: f13Xml("synthetic_hr_mixed", "infotable.xml") }, NOW);
    // BFLD resolves by name; Delta, Simplex (SMPLX is in the ticker map of the helper), Zzyzx and Twinname: see below.
    expect(r).toMatchObject({ status: "stored", resolved: 2, unresolved: 3 });
    expect(unresolvedCusips(db, ACTIVIST_CIK)).toEqual([
      { cusip6: "247301", nameOfIssuer: "DELTA FERN LOGISTICS INC", cusip: "247301100", period: expect.any(String) },
      { cusip6: "90000A", nameOfIssuer: "TWINNAME INDUSTRIES INC", cusip: "90000A101", period: expect.any(String) },
      { cusip6: "98999X", nameOfIssuer: "ZZYZX UNLISTED LTD", cusip: "98999X104", period: expect.any(String) },
    ]);
    setManualCusip(db, "98999X104", "AMZN", NOW);
    expect(unresolvedCusips(db, ACTIVIST_CIK).map((u) => u.cusip6)).toEqual(["247301", "90000A"]);
  });
});
