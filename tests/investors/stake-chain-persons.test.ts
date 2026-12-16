import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { migrate } from "@/lib/db";
import { classKeyOf, chainLatest, linkChains, loadChainStakes, normalizePersonName, openIssuers, personRef } from "@/lib/investors/stake-chain";
import { ingestStakeFiling } from "@/lib/investors/stake-ingest";
import { superinvestorBasis } from "@/lib/investors/superinvestor";
import { investorsForIssuer } from "@/lib/queries/investors";
import { ACTIVIST_CIK, investorId, setupInvestorDb, type Db } from "./helpers";

const NOW = new Date("2026-11-26T15:00:00Z");
const ISSUER = "0009700077";

interface P { cik: string | null; name: string; pct: string }
/** A synthetic 13D/13G with the given persons; a null `cusip` leaves the CUSIP element out. */
function xml(form: string, persons: P[], cusip: string | null, issuer = ISSUER) {
  const people = persons
    .map(
      (p) => `<reportingPersonInfo>${p.cik ? `<reportingPersonCIK>${p.cik}</reportingPersonCIK><reportingPersonNoCIK>N</reportingPersonNoCIK>` : "<reportingPersonNoCIK>Y</reportingPersonNoCIK>"}
        <reportingPersonName>${p.name}</reportingPersonName><fundType>OO</fundType><citizenshipOrOrganization>DE</citizenshipOrOrganization>
        <soleVotingPower>1.00</soleVotingPower><sharedVotingPower>0.00</sharedVotingPower><soleDispositivePower>1.00</soleDispositivePower><sharedDispositivePower>0.00</sharedDispositivePower>
        <aggregateAmountOwned>1000000.00</aggregateAmountOwned><percentOfClass>${p.pct}</percentOfClass><typeOfReportingPerson>PN</typeOfReportingPerson></reportingPersonInfo>`,
    )
    .join("");
  return `<?xml version="1.0" encoding="UTF-8"?><edgarSubmission xmlns="http://www.sec.gov/edgar/schedule13D" xmlns:common="http://www.sec.gov/edgar/common"><schemaVersion>X0202</schemaVersion>
<headerData><submissionType>${form}</submissionType><filerInfo><filer><filerCredentials><cik>${ACTIVIST_CIK}</cik><ccc>XXXXXXXX</ccc></filerCredentials></filer><liveTestFlag>LIVE</liveTestFlag></filerInfo></headerData>
<formData><coverPageHeader><securitiesClassTitle>Class A Common Stock</securitiesClassTitle><dateOfEvent>11/18/2026</dateOfEvent><issuerInfo><issuerCIK>${issuer}</issuerCIK>${cusip ? `<issuerCusips><issuerCusipNumber>${cusip}</issuerCusipNumber></issuerCusips>` : ""}<issuerName>Tern Ridge Travel Inc</issuerName></issuerInfo></coverPageHeader>
<reportingPersons>${people}</reportingPersons><items1To7><item4><transactionPurpose>Investment.</transactionPurpose></item4></items1To7></formData></edgarSubmission>`;
}

let n = 0;
function put(db: Db, form: string, filedAt: string, persons: P[], cusip: string | null, filer: string = ACTIVIST_CIK) {
  const accession = `0000000000-26-${String(++n).padStart(6, "0")}`;
  const r = ingestStakeFiling(db, { accession, filerCik: filer, investorId: investorId(db), formType: form, filedAt, xml: xml(form, persons, cusip), historical: false }, NOW);
  expect(r.status).toBe("stored");
  return accession;
}
const prevs = (db: Db) => db.prepare("SELECT accession_no AS a, stake_pct AS pct, prev_stake_pct AS prev FROM stake_filing ORDER BY filed_at, accession_no").all() as { a: string; pct: string; prev: string | null }[];

describe("names and classes", () => {
  it("normalizes case, punctuation and legal suffixes", () => {
    expect(normalizePersonName("Tern Ridge Capital Management, L.P.")).toBe("tern ridge capital management");
    expect(normalizePersonName("TERN RIDGE CAPITAL MANAGEMENT LP")).toBe("tern ridge capital management");
    expect(normalizePersonName("The Harbor Group, Inc.")).toBe("harbor group");
  });

  it("class key: full CUSIP, else the only known CUSIP, else the normalized class title", () => {
    expect(classKeyOf(new Set(), "896945201", "Common")).toBe("cusip:896945201");
    expect(classKeyOf(new Set(["896945201"]), null, "Common")).toBe("cusip:896945201");
    expect(classKeyOf(new Set(["896945201"]), "896945201", "Common")).toBe("cusip:896945201");
    expect(classKeyOf(new Set(["896945201", "896945300"]), "", "Class A Common Stock")).toBe("title:class a common stock");
    expect(classKeyOf(new Set(), null, "Class A Common Stock")).toBe("title:class a common stock");
  });

  it("two persons match on equal CIKs; with a CIK missing on either side, on equal names; two different CIKs never match", () => {
    const db = setupInvestorDb();
    put(db, "SCHEDULE 13D", "2026-11-01", [{ cik: "0009999501", name: "Ann Test", pct: "6.0" }], "111111104");
    put(db, "SCHEDULE 13D/A", "2026-11-02", [{ cik: null, name: "ANN TEST", pct: "7.0" }], "111111104"); // name only
    put(db, "SCHEDULE 13D/A", "2026-11-03", [{ cik: "0009999502", name: "Ann Test", pct: "8.0" }], "111111104"); // other CIK, same name
    expect(prevs(db).map((r) => r.prev)).toEqual([null, "6", "7"]); // the name-only filing links both ways
  });

  it("two filings that both have CIKs and differ do not match, whatever the names say", () => {
    const db = setupInvestorDb();
    put(db, "SCHEDULE 13D", "2026-11-01", [{ cik: "0009999501", name: "Ann Test", pct: "6.0" }], "111111104");
    put(db, "SCHEDULE 13D/A", "2026-11-03", [{ cik: "0009999502", name: "Ann Test", pct: "8.0" }], "111111104");
    expect(prevs(db).map((r) => r.prev)).toEqual([null, null]);
  });
});

describe("TRIP-like: a blank CUSIP on the first filings", () => {
  const ciks = [{ cik: "0009999511", name: "Tern Ridge Capital Management LP", pct: "" }, { cik: "0009999512", name: "Tern Ridge Master Fund LP", pct: "" }];
  const withPct = (pct: string) => ciks.map((c) => ({ ...c, pct }));

  function build() {
    const db = setupInvestorDb();
    put(db, "SCHEDULE 13D", "2026-08-01", withPct("7.1"), null);
    put(db, "SCHEDULE 13D/A", "2026-09-01", withPct("6.2"), null);
    put(db, "SCHEDULE 13D/A", "2026-10-01", withPct("5.3"), "896945201");
    put(db, "SCHEDULE 13D/A", "2026-11-01", withPct("4.4"), "896945201");
    return db;
  }

  it("is one chain whose latest filing is 4.4%, with each previous the one before it", () => {
    const db = build();
    expect(prevs(db).map((r) => r.prev)).toEqual([null, "7.1", "6.2", "5.3"]);
    const all = loadChainStakes(db, investorId(db));
    expect(new Set(linkChains(all).chainOf.values()).size).toBe(1);
    expect(chainLatest(all).map((s) => s.pct)).toEqual(["4.4"]);
  });

  it("is not open, so there is no Big investors entry and a new signal gets no badge", () => {
    const db = build();
    expect(openIssuers(db, investorId(db), "5").size).toBe(0);
    expect(investorsForIssuer(db, ISSUER)).toEqual([]);
    expect(superinvestorBasis(db, ISSUER, "2026-11-20")).toEqual([]);
    // As of September the stake was still open.
    expect(superinvestorBasis(db, ISSUER, "2026-09-15").map((b) => b.basis)).toEqual([["13D/G 6.2%"]]);
  });

  it("a 13D/A that goes below 5% from the blank-CUSIP history is judged against 5.3, not as a new stake", () => {
    const db = setupInvestorDb();
    put(db, "SCHEDULE 13D", "2026-11-10", withPct("6.0"), null);
    put(db, "SCHEDULE 13D/A", "2026-11-20", withPct("4.9"), "896945201");
    expect(prevs(db).map((r) => r.prev)).toEqual([null, "6"]);
    expect(db.prepare("SELECT digest FROM notification_log ORDER BY id DESC LIMIT 1").pluck().get()).toBe(0); // 6.0 -> 4.9: a push
  });
});

describe("PS-like: three owner groups on one issuer, NULL person CIKs, same day, same CUSIP", () => {
  const ackman = (pct: string): P[] => [{ cik: null, name: "Ada Quill", pct }, { cik: null, name: "Quill Associates LLC", pct }];
  const israel = (pct: string): P[] => [{ cik: null, name: "Ben Marsh", pct }];
  const mgmt = (pct: string): P[] => [{ cik: null, name: "Harbor Square Management, L.P.", pct }, { cik: null, name: "Harbor Square Partner Group LP", pct }];
  const DAY = "2026-11-12";

  function build() {
    const db = setupInvestorDb();
    // Two of them are stored under the issuer's own CIK as the filer, which says nothing about who holds the stake.
    put(db, "SCHEDULE 13D/A", DAY, ackman("45.3"), "555555105", ISSUER);
    put(db, "SCHEDULE 13D/A", DAY, israel("7.8"), "555555105", ACTIVIST_CIK);
    put(db, "SCHEDULE 13D/A", DAY, mgmt("75.1"), "555555105", ISSUER);
    put(db, "SCHEDULE 13D/A", DAY, mgmt("72.6"), "555555105", ACTIVIST_CIK);
    put(db, "SCHEDULE 13D/A", DAY, ackman("45.3"), "555555105", ISSUER);
    return db;
  }

  it("makes three chains: 75.1 has no previous, 72.6 follows 75.1, the second 45.3 follows the first", () => {
    const db = build();
    expect(prevs(db).map((r) => `${r.pct}<-${r.prev}`)).toEqual(["45.3<-null", "7.8<-null", "75.1<-null", "72.6<-75.1", "45.3<-45.3"]);
    const all = loadChainStakes(db, investorId(db));
    expect(new Set(linkChains(all).chainOf.values()).size).toBe(3);
    expect(chainLatest(all).map((s) => s.pct).sort()).toEqual(["45.3", "7.8", "72.6"]);
  });

  it("every chain-latest filing counts: the issuer is open and shown", () => {
    const db = build();
    expect(openIssuers(db, investorId(db), "5").has(ISSUER)).toBe(true);
    expect(investorsForIssuer(db, ISSUER)[0]?.stake?.stakePct).toBe("72.6"); // the highest of the chain-latest filings
  });

  it("a combined filing listing two groups joins one chain only (the latest earlier filing it overlaps) and does not merge the other", () => {
    const db = build();
    put(db, "SCHEDULE 13D/A", "2026-11-13", [...ackman("46"), ...israel("8.0")], "555555105");
    const all = loadChainStakes(db, investorId(db));
    const links = linkChains(all);
    const combined = all.find((s) => s.pct === "46")!;
    const prev = links.prevOf.get(combined)!;
    // The latest earlier filing it overlaps in order is the second Ackman 45.3 (the same day, last accession).
    expect(prev.pct).toBe("45.3");
    expect(prevs(db).at(-1)).toMatchObject({ pct: "46", prev: "45.3" });
    // Ackman's chain continues with it; Israel's own chain keeps its 7.8 as latest and is not merged into it.
    expect(links.chainOf.get(combined)).toBe(links.chainOf.get(prev));
    const israelFiling = all.find((s) => s.pct === "7.8")!;
    expect(links.chainOf.get(israelFiling)).not.toBe(links.chainOf.get(combined));
    expect(new Set(links.chainOf.values()).size).toBe(3);
  });
});

describe("supersession by overlap", () => {
  const a = (pct: string): P[] => [{ cik: null, name: "Ada Quill", pct }];
  const b = (pct: string): P[] => [{ cik: null, name: "Ben Marsh", pct }];

  it("a later filing that overlaps two chains makes both earlier last filings not-latest, and the open state follows it", () => {
    const db = setupInvestorDb();
    put(db, "SCHEDULE 13D", "2026-11-01", a("30"), "555555105");
    put(db, "SCHEDULE 13D", "2026-11-02", b("20"), "555555105");
    expect(chainLatest(loadChainStakes(db, investorId(db))).map((s) => s.pct).sort()).toEqual(["20", "30"]);
    expect(openIssuers(db, investorId(db), "5").has(ISSUER)).toBe(true);
    // A and B file together at 3%: one filing, joined to B's chain for the previous %, but it supersedes both.
    put(db, "SCHEDULE 13D/A", "2026-11-03", [...a("3"), ...b("3")], "555555105");
    const all = loadChainStakes(db, investorId(db));
    expect(prevs(db).at(-1)).toMatchObject({ pct: "3", prev: "20" });
    expect(chainLatest(all).map((s) => s.pct)).toEqual(["3"]);
    expect(openIssuers(db, investorId(db), "5").has(ISSUER)).toBe(false);
    expect(investorsForIssuer(db, ISSUER)).toEqual([]);
    // As of the day before, both were still open.
    expect(chainLatest(all, "2026-11-02").map((s) => s.pct).sort()).toEqual(["20", "30"]);
    expect(superinvestorBasis(db, ISSUER, "2026-11-03")).toEqual([]);
  });

  it("the old last filing of the other chain stays latest when nothing later overlaps it", () => {
    const db = setupInvestorDb();
    put(db, "SCHEDULE 13D", "2026-11-01", a("30"), "555555105");
    put(db, "SCHEDULE 13D", "2026-11-02", b("20"), "555555105");
    put(db, "SCHEDULE 13D/A", "2026-11-03", b("3"), "555555105");
    expect(chainLatest(loadChainStakes(db, investorId(db))).map((s) => s.pct).sort()).toEqual(["3", "30"]);
  });
});

describe("class and holder separation", () => {
  it("another CUSIP is another chain", () => {
    const db = setupInvestorDb();
    const same: P[] = [{ cik: "0009999521", name: "Quill Fund LP", pct: "6.0" }];
    put(db, "SCHEDULE 13D", "2026-11-01", same, "111111104");
    put(db, "SCHEDULE 13D", "2026-11-02", same.map((p) => ({ ...p, pct: "9.0" })), "222222203");
    expect(prevs(db).map((r) => r.prev)).toEqual([null, null]);
  });

  it("personRef pads CIKs and normalizes names", () => {
    expect(personRef("123", "Foo, Inc.")).toEqual({ cik: "0000000123", name: "foo" });
  });
});

describe("migration 0029", () => {
  it("rewrites prev_stake_pct by persons and CUSIP without touching notification_log, and is stable", () => {
    const db = new Database(":memory:");
    migrate(db);
    db.prepare("INSERT INTO investor (slug, display_name, created_at) VALUES ('a', 'A', 't')").run();
    const add = db.prepare(
      "INSERT INTO stake_filing (accession_no, form_type, investor_id, filer_cik, issuer_cik, cusip, class_title, filed_at, is_legacy, stake_pct, prev_stake_pct, doc_url, created_at) VALUES (?, 'SCHEDULE 13D', 1, 'F', 'I', ?, 'Common', ?, 0, ?, ?, 'u', 't')",
    );
    const person = db.prepare("INSERT INTO stake_person (stake_filing_id, person_cik, name) VALUES (?, NULL, ?)");
    add.run("t1", null, "2026-01-01", "7", null); person.run(1, "Tern Ridge LP");
    add.run("t2", null, "2026-02-01", "6", null); person.run(2, "TERN RIDGE L.P."); // blank CUSIP split it from t3 before
    add.run("t3", "896945201", "2026-03-01", "4.4", null); person.run(3, "Tern Ridge, L.P.");
    add.run("t4", "896945201", "2026-03-01", "9", "4.4"); person.run(4, "Other Holder LLC"); // not the same holder
    db.prepare("DELETE FROM schema_migrations WHERE name = '0029_stake_chain_persons.sql'").run();
    const logBefore = db.prepare("SELECT count(*) FROM notification_log").pluck().get();
    migrate(db);
    expect(db.prepare("SELECT accession_no, prev_stake_pct FROM stake_filing ORDER BY id").all()).toEqual([
      { accession_no: "t1", prev_stake_pct: null },
      { accession_no: "t2", prev_stake_pct: "7" },
      { accession_no: "t3", prev_stake_pct: "6" },
      { accession_no: "t4", prev_stake_pct: null },
    ]);
    expect(db.prepare("SELECT count(*) FROM notification_log").pluck().get()).toBe(logBefore);
    expect(db.prepare("SELECT count(*) FROM signal WHERE superinvestor_json IS NOT NULL").pluck().get()).toBe(0);
  });
});
