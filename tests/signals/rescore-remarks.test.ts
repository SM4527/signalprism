import { describe, expect, it } from "vitest";
import { ingestFiling } from "@/lib/ingest";
import { archiveFetcher, candidates, rescoreRemarks } from "@/lib/signals/rescore-remarks";
import { recomputeIssuer } from "@/lib/signals/recompute";
import { setupInvestorDb } from "../investors/helpers";
import { fixtureXml } from "../sec/fixtures";

const ISSUER = "0009700061";
const A = fixtureXml("synthetic_two_class_derivative.xml"); // Vale Marcus, "See Remarks", remarks: President and CEO
/** A second insider at the same issuer: an explicit CFO title, no remarks. */
const B = A.replace("0009800061", "0009800062").replace(/Vale Marcus/g, "Rho Dana").replace("<officerTitle>See Remarks</officerTitle>", "<officerTitle>Chief Financial Officer</officerTitle>").replace(/<remarks>.*<\/remarks>/, "");
/** A third, outside the 30-day window of the others. */
const C = A.replace("0009800061", "0009800063").replace(/Vale Marcus/g, "Ines Pell").replace("<officerTitle>See Remarks</officerTitle>", "<officerTitle>Chief Operating Officer</officerTitle>").replace(/<remarks>.*<\/remarks>/, "").replaceAll("2026-11-17", "2026-08-05");
const fetchOf = (xmls: Record<string, string | null>) => async (_cik: string, accession: string) => xmls[accession] ?? null;

function put(db: ReturnType<typeof setupInvestorDb>, xml: string, accession: string, filedAt: string) {
  return ingestFiling(db, { accession, filedAt, issuerCik: ISSUER, xml }, { now: new Date(`${filedAt}T15:00:00Z`) });
}

/** The 0.6.0 state: A stored with a bare-flag role (here OTHER, so no cluster forms) and scored with it; B a director. */
function oldState(opts: { withB?: boolean } = {}) {
  const db = setupInvestorDb([]);
  db.prepare("INSERT INTO company (cik, ticker, name, active, in_manual, added_at) VALUES (?, 'MRDX-A', 'Meridian Holdings Co', 1, 1, 't')").run(ISSUER);
  put(db, A, "R-1", "2026-11-19");
  if (opts.withB) put(db, B, "R-2", "2026-11-20");
  db.prepare("UPDATE reporting_owner SET role = 'OTHER' WHERE owner_name = 'Vale Marcus'").run();
  db.prepare("UPDATE reporting_owner SET role = 'DIRECTOR' WHERE owner_name = 'Rho Dana'").run();
  recomputeIssuer(db, ISSUER, "2026-11-20");
  db.prepare("DELETE FROM notification_log").run();
  return db;
}
const score = (db: ReturnType<typeof setupInvestorDb>, owner: string) => db.prepare("SELECT s.score FROM signal s JOIN reporting_owner o ON o.id = s.owner_id WHERE o.owner_name = ?").pluck().get(owner) as number;
const role = (db: ReturnType<typeof setupInvestorDb>, owner: string) => db.prepare("SELECT role FROM reporting_owner WHERE owner_name = ?").pluck().get(owner) as string;
const dump = (db: ReturnType<typeof setupInvestorDb>) => JSON.stringify([
  db.prepare("SELECT id, role, officer_title_raw FROM reporting_owner ORDER BY id").all(),
  db.prepare("SELECT id, score, score_parts_json FROM signal ORDER BY id").all(),
  db.prepare("SELECT * FROM cluster ORDER BY id").all(),
  db.prepare("SELECT * FROM cluster_member ORDER BY cluster_id, signal_id").all(),
]);

describe("rescore:remarks", () => {
  it("a remarks title naming a CEO makes the role CEO and raises the score; the raw title stays as filed; nothing is queued", async () => {
    const db = oldState();
    const old = score(db, "Vale Marcus");
    expect(candidates(db).map((c) => c.accession)).toEqual(["R-1"]);
    const r = await rescoreRemarks(db, fetchOf({ "R-1": A }));
    expect(r.changed).toEqual([expect.objectContaining({ owner: "Vale Marcus", oldRole: "OTHER", newRole: "CEO", oldScore: old, newScore: old + 3 })]);
    expect(role(db, "Vale Marcus")).toBe("CEO");
    expect(db.prepare("SELECT officer_title_raw FROM reporting_owner").pluck().get()).toBe("See Remarks");
    expect(score(db, "Vale Marcus")).toBe(old + 3);
    expect(db.prepare("SELECT count(*) FROM notification_log").pluck().get()).toBe(0);
  });

  it("remarks that name no role leave the role and score unchanged", async () => {
    const db = setupInvestorDb([]);
    ingestFiling(db, { accession: "R-9", filedAt: "2026-11-19", issuerCik: "0009700062", xml: fixtureXml("synthetic_see_remarks_other.xml") }, { now: new Date("2026-11-19T15:00:00Z") });
    const before = dump(db);
    const xmlOther = fixtureXml("synthetic_see_remarks_other.xml");
    const r = await rescoreRemarks(db, fetchOf({ "R-9": xmlOther }));
    expect(r.changed).toEqual([]);
    expect(r.unchanged).toHaveLength(1);
    expect(dump(db)).toBe(before);
  });

  it("a second run changes nothing", async () => {
    const db = oldState();
    await rescoreRemarks(db, fetchOf({ "R-1": A }));
    const after = dump(db);
    const again = await rescoreRemarks(db, fetchOf({ "R-1": A }));
    expect(again.changed).toEqual([]);
    expect(again.unchanged).toHaveLength(1);
    expect(dump(db)).toBe(after);
  });

  it("a dry run writes nothing, and reports the same changes the real run makes, with other rescored signals and a cluster change", async () => {
    const db = oldState({ withB: true });
    const before = dump(db);
    expect(db.prepare("SELECT count(*) FROM cluster").pluck().get()).toBe(0);
    const dry = await rescoreRemarks(db, fetchOf({ "R-1": A }), { dryRun: true });
    expect(dump(db)).toBe(before);
    const real = await rescoreRemarks(db, fetchOf({ "R-1": A }));
    expect(real).toEqual(dry);
    expect(real.changed[0]).toMatchObject({ newRole: "CEO", cluster: "no cluster -> cluster of 2" });
    expect(real.alsoRescored.map((a) => a.owner)).toEqual(["Rho Dana"]);
    expect(db.prepare("SELECT insider_count FROM cluster").pluck().get()).toBe(2);
  });

  it("a cluster the rescore creates is marked announced: a normal poll afterwards pushes nothing, and writes no row", async () => {
    const db = oldState({ withB: true });
    await rescoreRemarks(db, fetchOf({ "R-1": A }));
    expect(db.prepare("SELECT last_alerted_count FROM cluster").pluck().get()).toBe(2);
    expect(db.prepare("SELECT count(*) FROM notification_log").pluck().get()).toBe(0);
    // A normal poll: another filing at the issuer, from someone outside the cluster's window.
    put(db, C, "R-3", "2026-11-25");
    expect(db.prepare("SELECT count(*) FROM notification_log WHERE kind = 'cluster'").pluck().get()).toBe(0);
    expect(db.prepare("SELECT count(*) FROM notification_log").pluck().get()).toBe(0);
  });

  it("a later insider who really grows the cluster still pushes it", async () => {
    const db = oldState({ withB: true });
    await rescoreRemarks(db, fetchOf({ "R-1": A }));
    const D = A.replace("0009800061", "0009800064").replace(/Vale Marcus/g, "Kit Orr").replace("<officerTitle>See Remarks</officerTitle>", "<officerTitle>Chief Operating Officer</officerTitle>").replace(/<remarks>.*<\/remarks>/, "");
    put(db, D, "R-4", "2026-11-23");
    expect(db.prepare("SELECT count(*) FROM notification_log WHERE kind = 'cluster'").pluck().get()).toBeGreaterThan(0);
  });

  it("regression: a rescore-marked cluster that grows past last_alerted_count pushes exactly once and records the new count", async () => {
    const db = oldState({ withB: true });
    await rescoreRemarks(db, fetchOf({ "R-1": A }));
    expect(db.prepare("SELECT last_alerted_count FROM cluster").pluck().get()).toBe(2);
    const D = A.replace("0009800061", "0009800064").replace(/Vale Marcus/g, "Kit Orr").replace("<officerTitle>See Remarks</officerTitle>", "<officerTitle>Chief Operating Officer</officerTitle>").replace(/<remarks>.*<\/remarks>/, "");
    put(db, D, "R-5", "2026-11-23");
    expect(db.prepare("SELECT count(*) FROM notification_log WHERE kind = 'cluster'").pluck().get()).toBe(1);
    expect(db.prepare("SELECT last_alerted_count FROM cluster").pluck().get()).toBe(3);
  });

  it("a failed fetch is listed and skipped; an unreadable file too", async () => {
    const db = oldState();
    const before = dump(db);
    const r = await rescoreRemarks(db, fetchOf({}));
    expect(r.fetchFailed).toEqual([{ accession: "R-1" }]);
    const bad = await rescoreRemarks(db, fetchOf({ "R-1": "<not-a-form4/>" }));
    expect(bad.parseError).toEqual([{ accession: "R-1" }]);
    expect(dump(db)).toBe(before);
  });

  it("stops and reports when a score would move for a reason other than the role, writing nothing for that filing", async () => {
    const db = oldState();
    db.prepare("UPDATE signal SET score = 99").run(); // a stored score that a plain recompute would change
    const before = dump(db);
    const r = await rescoreRemarks(db, fetchOf({ "R-1": A }));
    expect(r.drift?.accession).toBe("R-1");
    expect(r.drift?.items[0]).toContain("score 99");
    expect(r.changed).toEqual([]);
    expect(dump(db)).toBe(before);
    const dry = await rescoreRemarks(db, fetchOf({ "R-1": A }), { dryRun: true });
    expect(dry.drift).not.toBeNull();
  });

  it("only non-superseded signals are candidates", () => {
    const db = oldState();
    db.prepare("UPDATE signal SET superseded_by_filing_id = filing_id").run();
    expect(candidates(db)).toEqual([]);
  });
});

describe("archiveFetcher", () => {
  const urls = { dataUrl: "http://sec.test/data", archivesUrl: "http://sec.test/arch" };
  const dir = `http://sec.test/arch/Archives/edgar/data/${Number(ISSUER)}/000000000026000001`;
  const stub = (files: Record<string, string>) => {
    const asked: string[] = [];
    return { asked, client: { get: async (u: string) => { asked.push(u); if (u in files) return files[u]!; throw new Error("404"); } } };
  };
  const index = JSON.stringify({ directory: { item: [{ name: "xslF345X05" }, { name: "form4.xml" }] } });

  it("fetches by accession under the issuer's archive folder, without the submissions list", async () => {
    const s = stub({ [`${dir}/index.json`]: index, [`${dir}/form4.xml`]: A });
    expect(await archiveFetcher(s.client, urls)(ISSUER, "0000000000-26-000001")).toBe(A);
    expect(s.asked.some((u) => u.includes("submissions"))).toBe(false);
  });

  it("falls back to the submissions list when the folder cannot be read", async () => {
    const sub = JSON.stringify({ filings: { recent: { accessionNumber: ["0000000000-26-000001"], filingDate: ["2026-11-19"], form: ["4"], primaryDocument: ["xslF345X05/form4.xml"] } } });
    const s = stub({ [`http://sec.test/data/submissions/CIK${ISSUER}.json`]: sub, [`${dir}/form4.xml`]: A });
    expect(await archiveFetcher(s.client, urls)(ISSUER, "0000000000-26-000001")).toBe(A);
  });

  it("returns null when neither has it", async () => {
    expect(await archiveFetcher(stub({}).client, urls)(ISSUER, "0000000000-26-000001")).toBeNull();
  });
});

describe("evaluate gate regression", () => {
  it("a new cluster (last_alerted_count 0) still pushes at ingest", () => {
    const db = setupInvestorDb([]);
    db.prepare("INSERT INTO company (cik, ticker, name, active, in_manual, added_at) VALUES (?, 'MRDX-A', 'Meridian Holdings Co', 1, 1, 't')").run(ISSUER);
    put(db, A, "G-1", "2026-11-19");
    expect(db.prepare("SELECT count(*) FROM notification_log WHERE kind = 'cluster'").pluck().get()).toBe(0);
    put(db, B, "G-2", "2026-11-20");
    expect(db.prepare("SELECT count(*) FROM notification_log WHERE kind = 'cluster'").pluck().get()).toBe(1);
    expect(db.prepare("SELECT last_alerted_count FROM cluster").pluck().get()).toBe(2);
  });
});
