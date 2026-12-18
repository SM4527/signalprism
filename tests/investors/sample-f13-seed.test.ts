import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openDb } from "@/lib/db";
import { unresolvedCusips } from "@/lib/investors/cusip";
import { readInvestorSeed, seedInvestors } from "@/lib/investors/seed";
import { allLiveSignals } from "@/lib/queries/signals";
import { seedSample, seedSampleF13Filings, seedSampleInvestorFilings, seedSampleStakeFilings } from "@/lib/seed-sample";
import { storeTickerMap } from "@/lib/sec/ticker-map";
import { seedDefaults } from "@/lib/signals/rules";
import { notifications } from "./helpers";

const TODAY = "2026-12-10";
const NOON = new Date(`${TODAY}T17:00:00Z`);
const FILER = "0009999001";

/** The order of the sample stack's startup: investors, 13D/13G, 13F, then the insider signals (the badge is decided at creation). */
async function sampleDb(f13 = true) {
  const db = openDb(":memory:");
  seedDefaults(db);
  storeTickerMap(db, readFileSync(join(process.cwd(), "tests", "fixtures", "sample", "company_tickers.json"), "utf8"), NOON);
  seedInvestors(db, readInvestorSeed(), NOON);
  seedSampleStakeFilings(db, TODAY);
  if (f13) seedSampleF13Filings(db, TODAY);
  seedSample(db, TODAY);
  await seedSampleInvestorFilings(db, TODAY);
  return db;
}

describe("the sample stack's 13F", () => {
  it("has real f13_change rows: three adjacent quarters (Q-2, Q-1, now), each diffed against the one before", async () => {
    const db = await sampleDb();
    const rows = db.prepare("SELECT period, prev_period AS prev, kind, count(*) AS n FROM f13_change GROUP BY period, kind ORDER BY period, kind").all();
    expect(rows).toEqual([
      { period: "2026-06-30", prev: "2026-03-31", kind: "unchanged", n: 2 },
      { period: "2026-09-30", prev: "2026-06-30", kind: "added", n: 1 },
      { period: "2026-09-30", prev: "2026-06-30", kind: "exited", n: 1 },
      // B4: 5 -> 6. The NEW HOLDINGS amendment (DUNMORE, filed after the RESTATEMENT) is now merged into the filer's Q3 report.
      { period: "2026-09-30", prev: "2026-06-30", kind: "new", n: 6 },
    ]);
    expect(db.prepare("SELECT count(*) FROM notification_log WHERE f13_investor_id IS NOT NULL").pluck().get()).toBe(0);
  });

  it("B4 statuses: Q1 no_previous, Q2 filer_missing (the old filer never filed it), Q3 complete but not final; one open flag for the sample", async () => {
    const db = await sampleDb();
    expect(db.prepare("SELECT period, status, deadline, expected_filers_json AS expected, diff_final AS final FROM f13_period ORDER BY period").all()).toEqual([
      { period: "2026-03-31", status: "no_previous", deadline: "2026-05-15", expected: "[]", final: 0 },
      // Expected for Q2 = who filed Q1 = the old filer, which moved its 13F to the main filer: missing after 2026-08-14 + 3 business days.
      { period: "2026-06-30", status: "filer_missing", deadline: "2026-08-14", expected: '["0009999011"]', final: 0 },
      // Expected for Q3 = who filed Q2 = the main filer, which filed; the second filer is new in Q3. Complete, but the previous
      // period is not, so the changes are not final (B5 sends no summary until the flag is resolved).
      { period: "2026-09-30", status: "complete", deadline: "2026-11-16", expected: '["0009999001"]', final: 0 },
    ]);
    expect(db.prepare("SELECT period, filer_cik AS filer, kind, resolved_at AS resolved FROM f13_filer_issue").all()).toEqual([
      { period: "2026-06-30", filer: "0009999011", kind: "13f_missing", resolved: null },
    ]);
    expect(db.prepare("SELECT DISTINCT note FROM f13_change WHERE period = '2026-09-30'").pluck().all()).toEqual(["previous period incomplete (filer missing)"]);
    expect(db.prepare("SELECT period, completed_via FROM f13_period ORDER BY period").all()).toEqual([
      { period: "2026-03-31", completed_via: "poll" },
      { period: "2026-06-30", completed_via: null },
      { period: "2026-09-30", completed_via: "poll" },
    ]);
  });

  it("stores the manifest: every period kept, the RESTATEMENT and the NEW HOLDINGS after it latest, the malformed ones as parse errors", async () => {
    const db = await sampleDb();
    expect(db.prepare("SELECT accession_no AS a, amendment_type AS type, applied, is_latest AS latest FROM f13_filing ORDER BY filed_at").all()).toEqual([
      { a: "9999999999-26-000307", type: null, applied: 1, latest: 0 }, // the old filer's Q (its 13F moved to the other filer)
      { a: "9999999999-26-000301", type: null, applied: 1, latest: 0 },
      { a: "9999999999-26-000302", type: null, applied: 1, latest: 0 },
      { a: "9999999999-26-000303", type: "RESTATEMENT", applied: 1, latest: 1 },
      { a: "9999999999-26-000308", type: null, applied: 1, latest: 1 }, // the second filer, same period: latest too, summed
      // B4: NEW HOLDINGS is applied and part of the main filer's Q3 report (filed after the RESTATEMENT), so it is latest too.
      { a: "9999999999-26-000304", type: "NEW HOLDINGS", applied: 1, latest: 1 },
    ]);
    expect(db.prepare("SELECT accession_no, error FROM filer_parse_error WHERE accession_no LIKE '9999999999-26-0003%' ORDER BY accession_no").all()).toEqual([
      { accession_no: "9999999999-26-000305", error: "malformed_xml" },
      { accession_no: "9999999999-26-000306", error: "malformed_xml" },
    ]);
    // Nothing is pruned (B2): every row of every applied filing is stored, put/call and PRN rows included. The holdings
    // (SH, no put/call) are the 8 the readers always saw (5 + 1 of the latest, 2 of the old filer's kept filing) plus, since B4,
    // the one DUNMORE row of the merged NEW HOLDINGS (17 -> 18 rows, 8 -> 9 holdings).
    expect(db.prepare("SELECT count(*) FROM f13_holding").pluck().get()).toBe(18);
    expect(db.prepare("SELECT count(*) FROM f13_holding WHERE ssh_prn_type = 'SH' AND put_call IS NULL AND f13_filing_id IN (SELECT id FROM f13_filing WHERE is_latest = 1 OR accession_no = '9999999999-26-000307')").pluck().get()).toBe(9);
    expect(notifications(db).filter((n) => n.kind !== "stake" && n.kind !== "investor" && n.kind !== "signal" && n.kind !== "cluster")).toEqual([]);
  });

  it("resolves by 13D/13G and by name, leaves the ambiguous and unknown ones, and the excluded issuer is still held", async () => {
    const db = await sampleDb();
    expect(db.prepare("SELECT cusip6, source, confirmed FROM cusip_map WHERE cusip6 IN ('096710', '247301', '828806') ORDER BY cusip6").all()).toEqual([
      { cusip6: "096710", source: "name", confirmed: 0 },
      { cusip6: "247301", source: "13dg", confirmed: 1 },
      { cusip6: "828806", source: "name", confirmed: 0 },
    ]);
    expect(unresolvedCusips(db, FILER).map((u) => u.nameOfIssuer)).toEqual(["TWINNAME INDUSTRIES INC", "ZZYZX UNLISTED LTD"]);
  });

  it("two live sample signals show the badge (B4: DNMF is new, from the merged NEW HOLDINGS), both at watch-list issuers", async () => {
    const db = await sampleDb();
    const badged = allLiveSignals(db).filter((s) => s.superinvestor);
    // B4: was one (BFLD). The NEW HOLDINGS amendment puts Dunmore Foods (DNMF) into the investor's current 13F, so its seeded
    // signal is born with the badge. Listed as a deliberate sample change.
    expect(badged.map((s) => s.ticker).sort()).toEqual(["BFLD", "DNMF"]);
    const bfld = badged.find((s) => s.ticker === "BFLD")!;
    expect(bfld.parts.map((p) => p.label).filter((l) => l.startsWith("Superinvestor-held"))).toEqual([
      expect.stringMatching(/^Superinvestor-held \(Sample Activist LP \(synthetic\), 13F \d{4}-\d{2}-\d{2}\)$/),
    ]);
    // The investor's own signals and the excluded issuer's are never badged.
    expect(db.prepare("SELECT count(*) FROM signal WHERE source = 'investor' AND superinvestor_json IS NOT NULL").pluck().get()).toBe(0);
  });

  it("without the 13F there is no badge, and the rest of the sample is the same", async () => {
    const without = await sampleDb(false);
    const withF13 = await sampleDb();
    expect(allLiveSignals(without).some((s) => s.superinvestor)).toBe(false);
    const strip = (db: typeof without) => allLiveSignals(db).map((s) => ({ ...s, id: 0, superinvestor: false, superinvestorBasis: null, score: 0, parts: [] }));
    expect(strip(withF13)).toEqual(strip(without));
  });

  it("is idempotent", async () => {
    const db = await sampleDb();
    expect(seedSampleF13Filings(db, TODAY)).toBe(0);
    expect(db.prepare("SELECT count(*) FROM f13_filing").pluck().get()).toBe(6);
  });

  it("after the filer switch the investor has one latest period; the old filer's older 13F is not latest", async () => {
    const db = await sampleDb();
    expect(db.prepare("SELECT DISTINCT period_of_report FROM f13_filing WHERE is_latest = 1").pluck().all()).toHaveLength(1); // both current filers at that period
    expect(db.prepare("SELECT is_latest FROM f13_filing WHERE accession_no = '9999999999-26-000307'").pluck().get()).toBe(0);
  });
});
