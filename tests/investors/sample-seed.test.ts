import { expect, it } from "vitest";
import { openDb } from "@/lib/db";
import { readInvestorSeed, seedInvestors } from "@/lib/investors/seed";
import { seedSample, seedSampleInvestorFilings } from "@/lib/seed-sample";
import { seedDefaults } from "@/lib/signals/rules";
import { storeTickerMap } from "@/lib/sec/ticker-map";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const TODAY = "2026-12-10";

async function sampleDb() {
  const db = openDb(":memory:");
  seedDefaults(db);
  storeTickerMap(db, readFileSync(join(process.cwd(), "tests", "fixtures", "sample", "company_tickers.json"), "utf8"), new Date(`${TODAY}T12:00:00Z`));
  seedInvestors(db, readInvestorSeed(), new Date(`${TODAY}T12:00:00Z`));
  seedSample(db, TODAY);
  await seedSampleInvestorFilings(db, TODAY);
  return db;
}

it("the sample stack shows followed-investor signals at issuers that are not on the watch list", async () => {
  const db = await sampleDb();
  const rows = db
    .prepare(
      `SELECT c.ticker, c.active, c.in_followed, s.source, i.slug FROM signal s JOIN company c ON c.cik = s.issuer_cik
       JOIN investor i ON i.id = s.investor_id ORDER BY c.ticker`,
    )
    .all();
  expect(rows).toEqual([
    { ticker: "IRWP", active: 0, in_followed: 1, source: "investor", slug: "sample-activist" },
    { ticker: "IRWP", active: 0, in_followed: 1, source: "investor", slug: "sample-activist" },
    { ticker: "LRKD", active: 0, in_followed: 1, source: "investor", slug: "sample-activist" },
    { ticker: "MRLW", active: 0, in_followed: 1, source: "investor", slug: "sample-activist" },
    { ticker: "MRLW", active: 0, in_followed: 1, source: "investor", slug: "sample-activist" },
    { ticker: "SMPLX", active: 0, in_followed: 1, source: "investor", slug: "sample-activist" },
  ]);
});

it("seeds all six sample investors; Icahn's tickers are not in the sample map, so they show as unresolved", async () => {
  const db = await sampleDb();
  expect(db.prepare("SELECT slug FROM investor ORDER BY slug").pluck().all()).toEqual(["abrams", "icahn", "pershing-square", "sample-activist", "sample-splits", "tci"]); // sample-splits: B5b, the synthetic split/CUSIP/units investor
  expect(db.prepare("SELECT source_value FROM investor_exclusion_unresolved ORDER BY source_value").pluck().all()).toEqual(["CVI", "IEP", "UAN"]);
  expect(db.prepare("SELECT source_value FROM investor_excluded_issuer").pluck().all()).toEqual(["SMPLX"]);
});

it("seeds the investor filings once and keeps them off the watch list", async () => {
  const db = await sampleDb();
  expect(await seedSampleInvestorFilings(db, TODAY)).toBe(0);
  expect(db.prepare("SELECT count(*) FROM company WHERE active = 1 AND in_followed = 1").pluck().get()).toBe(0);
});
