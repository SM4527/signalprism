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
      { period: "2026-09-30", prev: "2026-06-30", kind: "new", n: 5 },
    ]);
    expect(db.prepare("SELECT count(*) FROM notification_log WHERE f13_investor_id IS NOT NULL").pluck().get()).toBe(0);
  });

  it("stores the manifest: every period kept, the RESTATEMENT latest, NEW HOLDINGS unapplied, the malformed ones as parse errors", async () => {
    const db = await sampleDb();
    expect(db.prepare("SELECT accession_no AS a, amendment_type AS type, applied, is_latest AS latest FROM f13_filing ORDER BY filed_at").all()).toEqual([
      { a: "9999999999-26-000307", type: null, applied: 1, latest: 0 }, // the old filer's Q (its 13F moved to the other filer)
      { a: "9999999999-26-000301", type: null, applied: 1, latest: 0 },
      { a: "9999999999-26-000302", type: null, applied: 1, latest: 0 },
      { a: "9999999999-26-000303", type: "RESTATEMENT", applied: 1, latest: 1 },
      { a: "9999999999-26-000308", type: null, applied: 1, latest: 1 }, // the second filer, same period: latest too, summed
      { a: "9999999999-26-000304", type: "NEW HOLDINGS", applied: 0, latest: 0 },
    ]);
    expect(db.prepare("SELECT accession_no, error FROM filer_parse_error WHERE accession_no LIKE '9999999999-26-0003%' ORDER BY accession_no").all()).toEqual([
      { accession_no: "9999999999-26-000305", error: "malformed_xml" },
      { accession_no: "9999999999-26-000306", error: "malformed_xml" },
    ]);
    // Nothing is pruned (B2): every row of every applied filing is stored, put/call and PRN rows included. The holdings
    // (SH, no put/call) are the 8 the readers always saw: 5 + 1 of the latest, 2 of the old filer's kept filing.
    expect(db.prepare("SELECT count(*) FROM f13_holding").pluck().get()).toBe(17);
    expect(db.prepare("SELECT count(*) FROM f13_holding WHERE ssh_prn_type = 'SH' AND put_call IS NULL AND f13_filing_id IN (SELECT id FROM f13_filing WHERE is_latest = 1 OR accession_no = '9999999999-26-000307')").pluck().get()).toBe(8);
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

  it("exactly one live sample signal shows the badge, and it is at a watch-list issuer", async () => {
    const db = await sampleDb();
    const badged = allLiveSignals(db).filter((s) => s.superinvestor);
    expect(badged).toHaveLength(1);
    expect(badged[0].ticker).toBe("BFLD");
    expect(badged[0].parts.map((p) => p.label).filter((l) => l.startsWith("Superinvestor-held"))).toEqual([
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
