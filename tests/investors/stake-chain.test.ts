import Database from "better-sqlite3";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { migrate } from "@/lib/db";
import { ingestStakeFiling } from "@/lib/investors/stake-ingest";
import { investorsForIssuer } from "@/lib/queries/investors";
import { buildInvestor } from "@/lib/mcp/build";
import { superinvestorBasis } from "@/lib/investors/superinvestor";
import { ACTIVIST_CIK, investorId, notifications, setupInvestorDb, type Db } from "./helpers";

const NOW = new Date("2026-11-26T15:00:00Z");
const FILER_B = "0009999011";
const ISSUER = "0009700034";

interface P { cik: string | null; pct: string }
function xml(form: string, persons: P[], cusip = "304301105") {
  const people = persons
    .map(
      (p, i) => `<reportingPersonInfo>${p.cik ? `<reportingPersonCIK>${p.cik}</reportingPersonCIK><reportingPersonNoCIK>N</reportingPersonNoCIK>` : "<reportingPersonNoCIK>Y</reportingPersonNoCIK>"}
        <reportingPersonName>Person ${i}</reportingPersonName><fundType>OO</fundType><citizenshipOrOrganization>DE</citizenshipOrOrganization>
        <soleVotingPower>1.00</soleVotingPower><sharedVotingPower>0.00</sharedVotingPower><soleDispositivePower>1.00</soleDispositivePower><sharedDispositivePower>0.00</sharedDispositivePower>
        <aggregateAmountOwned>1000000.00</aggregateAmountOwned><percentOfClass>${p.pct}</percentOfClass><typeOfReportingPerson>PN</typeOfReportingPerson></reportingPersonInfo>`,
    )
    .join("");
  return `<?xml version="1.0" encoding="UTF-8"?><edgarSubmission xmlns="http://www.sec.gov/edgar/schedule13D" xmlns:common="http://www.sec.gov/edgar/common"><schemaVersion>X0202</schemaVersion>
<headerData><submissionType>${form}</submissionType><filerInfo><filer><filerCredentials><cik>${persons[0].cik ?? ACTIVIST_CIK}</cik><ccc>XXXXXXXX</ccc></filerCredentials></filer><liveTestFlag>LIVE</liveTestFlag></filerInfo></headerData>
<formData><coverPageHeader><securitiesClassTitle>Common Stock</securitiesClassTitle><dateOfEvent>11/18/2026</dateOfEvent><issuerInfo><issuerCIK>${ISSUER}</issuerCIK><issuerCusips><issuerCusipNumber>${cusip}</issuerCusipNumber></issuerCusips><issuerName>Fable Harbor Energy Inc</issuerName></issuerInfo></coverPageHeader>
<reportingPersons>${people}</reportingPersons><items1To7><item4><transactionPurpose>Investment.</transactionPurpose></item4></items1To7></formData></edgarSubmission>`;
}

let n = 0;
function put(db: Db, form: string, filedAt: string, polledUnder: string, persons: P[], cusip?: string) {
  return ingestStakeFiling(db, { accession: `C-${++n}`, filerCik: polledUnder, investorId: investorId(db), formType: form, filedAt, xml: xml(form, persons, cusip), historical: false }, NOW);
}
function setup() {
  const db = setupInvestorDb();
  db.prepare("INSERT INTO investor_filer (investor_id, filer_cik, label) VALUES (?, ?, 'Old filer')").run(investorId(db), FILER_B);
  db.prepare("INSERT INTO investor_filer (investor_id, filer_cik, label) VALUES (?, '0009999002', 'Co-filer')").run(investorId(db));
  return db;
}
const rows = (db: Db) => db.prepare("SELECT accession_no AS a, filer_cik AS f, stake_pct AS pct, prev_stake_pct AS prev FROM stake_filing ORDER BY filed_at, accession_no").all();

describe("previous % follows the same filer", () => {
  it("two filers on one issuer with interleaved dates: each previous is its own", () => {
    const db = setup();
    put(db, "SCHEDULE 13D", "2026-11-01", ACTIVIST_CIK, [{ cik: ACTIVIST_CIK, pct: "6.0" }]);
    put(db, "SCHEDULE 13D", "2026-11-02", FILER_B, [{ cik: FILER_B, pct: "45.3" }]);
    put(db, "SCHEDULE 13D/A", "2026-11-03", ACTIVIST_CIK, [{ cik: ACTIVIST_CIK, pct: "7.8" }]);
    put(db, "SCHEDULE 13D/A", "2026-11-03", FILER_B, [{ cik: FILER_B, pct: "75.1" }]);
    expect(rows(db).map((r) => (r as { pct: string; prev: string | null }).prev)).toEqual([null, null, "6", "45.3"]);
  });

  it("a joint filing (two reporting persons, stored once) keeps following the same filer across 3 filings, whichever co-filer's list found it", () => {
    const db = setup();
    const joint = (pct: string): P[] => [{ cik: ACTIVIST_CIK, pct }, { cik: "0009999002", pct }];
    put(db, "SCHEDULE 13D", "2026-10-01", ACTIVIST_CIK, joint("6.0"));
    put(db, "SCHEDULE 13D", "2026-10-05", FILER_B, [{ cik: FILER_B, pct: "30.0" }]); // another filer in between
    put(db, "SCHEDULE 13D/A", "2026-10-10", "0009999002", joint("7.0")); // found under the co-filer's list
    put(db, "SCHEDULE 13D/A", "2026-10-20", ACTIVIST_CIK, joint("8.5"));
    expect(rows(db).map((r) => (r as { prev: string | null }).prev)).toEqual([null, null, "6", "7"]);
  });

  it("another class of the same issuer is its own chain", () => {
    const db = setup();
    put(db, "SCHEDULE 13D", "2026-11-01", ACTIVIST_CIK, [{ cik: ACTIVIST_CIK, pct: "6.0" }], "304301105");
    put(db, "SCHEDULE 13D", "2026-11-02", ACTIVIST_CIK, [{ cik: ACTIVIST_CIK, pct: "9.0" }], "311111104");
    expect(rows(db).map((r) => (r as { prev: string | null }).prev)).toEqual([null, null]);
  });

  it("a cross-filer sequence no longer gives a wrong 13D/A decision", () => {
    const db = setup();
    put(db, "SCHEDULE 13D", "2026-11-20", ACTIVIST_CIK, [{ cik: ACTIVIST_CIK, pct: "6.0" }]);
    put(db, "SCHEDULE 13D", "2026-11-21", FILER_B, [{ cik: FILER_B, pct: "45.0" }]);
    const before = notifications(db).length;
    // +0.3 pp on the first filer's own chain: a digest entry. Chained to the other filer's 45% it would have pushed (a 38.7 pp "move").
    put(db, "SCHEDULE 13D/A", "2026-11-22", ACTIVIST_CIK, [{ cik: ACTIVIST_CIK, pct: "6.3" }]);
    const added = notifications(db).slice(before);
    expect(added).toHaveLength(1);
    expect(db.prepare("SELECT digest FROM notification_log ORDER BY id DESC LIMIT 1").pluck().get()).toBe(1);
    // And a below-5% decision: the other filer's 45% must not make this look like an exit (nor hide one).
    put(db, "SCHEDULE 13D/A", "2026-11-23", ACTIVIST_CIK, [{ cik: ACTIVIST_CIK, pct: "4.9" }]);
    expect(db.prepare("SELECT priority, digest FROM notification_log ORDER BY id DESC LIMIT 1").get()).toMatchObject({ digest: 0 }); // 6.3 -> 4.9: a push
  });
});

describe("open stakes are per filer", () => {
  it("open while any filer's latest filing is at or above 5%, closed when all are below", () => {
    const db = setup();
    put(db, "SCHEDULE 13D", "2026-11-01", ACTIVIST_CIK, [{ cik: ACTIVIST_CIK, pct: "6.0" }]);
    put(db, "SCHEDULE 13D", "2026-11-02", FILER_B, [{ cik: FILER_B, pct: "45.0" }]);
    put(db, "SCHEDULE 13D/A", "2026-11-10", FILER_B, [{ cik: FILER_B, pct: "2.0" }]); // B exits, A is still at 6%
    expect(investorsForIssuer(db, ISSUER)[0].stake?.stakePct).toBe("6");
    expect(buildInvestor(db, "sample-activist", NOW)!.stakes.every((s) => s.open)).toBe(true);
    put(db, "SCHEDULE 13D/A", "2026-11-11", ACTIVIST_CIK, [{ cik: ACTIVIST_CIK, pct: "4.0" }]);
    expect(investorsForIssuer(db, ISSUER)).toEqual([]);
    expect(buildInvestor(db, "sample-activist", NOW)!.stakes.every((s) => !s.open)).toBe(true);
  });

  it("the badge's open stake as of a date follows the same rule", () => {
    const db = setup();
    put(db, "SCHEDULE 13D", "2026-11-01", ACTIVIST_CIK, [{ cik: ACTIVIST_CIK, pct: "6.0" }]);
    put(db, "SCHEDULE 13D/A", "2026-11-11", ACTIVIST_CIK, [{ cik: ACTIVIST_CIK, pct: "4.0" }]);
    expect(superinvestorBasis(db, ISSUER, "2026-11-05").map((b) => b.basis)).toEqual([["13D/G 6%"]]);
    expect(superinvestorBasis(db, ISSUER, "2026-11-15")).toEqual([]);
  });
});

describe("migration 0025", () => {
  it("rewrites prev_stake_pct of existing rows per filer, without touching notification_log, and is stable", () => {
    const db = new Database(":memory:");
    migrate(db);
    db.prepare("INSERT INTO investor (slug, display_name, created_at) VALUES ('a', 'A', 't')").run();
    db.prepare("INSERT INTO investor_filer (investor_id, filer_cik) VALUES (1, 'F1'), (1, 'F2')").run();
    const put2 = db.prepare(
      "INSERT INTO stake_filing (accession_no, form_type, investor_id, filer_cik, issuer_cik, cusip, filed_at, is_legacy, stake_pct, prev_stake_pct, doc_url, created_at) VALUES (?, 'SCHEDULE 13D', 1, ?, 'I', '304301105', ?, 0, ?, ?, 'u', 't')",
    );
    put2.run("s1", "F1", "2026-01-01", "6", null);
    put2.run("s2", "F2", "2026-01-02", "45", "6"); // chained across filers: wrong
    put2.run("s3", "F1", "2026-01-03", "7", "45"); // wrong
    const person = db.prepare("INSERT INTO stake_person (stake_filing_id, person_cik, name) VALUES (?, ?, 'P')");
    person.run(1, "F1");
    person.run(2, "F2");
    person.run(3, "F1");
    const file = readdirSync("migrations").find((f) => f.startsWith("0025"))!;
    db.prepare("DELETE FROM schema_migrations WHERE name = ?").run(file);
    const logBefore = db.prepare("SELECT count(*) FROM notification_log").pluck().get();
    migrate(db);
    expect(db.prepare("SELECT accession_no, prev_stake_pct FROM stake_filing ORDER BY id").all()).toEqual([
      { accession_no: "s1", prev_stake_pct: null },
      { accession_no: "s2", prev_stake_pct: null },
      { accession_no: "s3", prev_stake_pct: "6" },
    ]);
    expect(db.prepare("SELECT count(*) FROM notification_log").pluck().get()).toBe(logBefore);
    expect(readFileSync(join("migrations", file), "utf8")).toContain("never touches notification_log");
  });
});
