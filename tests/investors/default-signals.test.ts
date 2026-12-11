import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openDb } from "@/lib/db";
import { readInvestorSeed, seedInvestors } from "@/lib/investors/seed";
import { DEFAULT_FILTERS, listSignals, parseFilters } from "@/lib/queries/signals";
import { storeTickerMap } from "@/lib/sec/ticker-map";
import { seedSample, seedSampleF13Filings, seedSampleInvestorFilings, seedSampleStakeFilings } from "@/lib/seed-sample";
import { seedDefaults } from "@/lib/signals/rules";

const TODAY = "2026-12-10";
const NOW = new Date(`${TODAY}T12:00:00Z`);
const tickers = () => readFileSync(join(process.cwd(), "tests", "fixtures", "sample", "company_tickers.json"), "utf8");

/** pre-10e: the watch-list sample alone. 10e: the same plus investors, their 13D/13G, 13F and Form 4s. */
async function build(withInvestors: boolean) {
  const db = openDb(":memory:");
  seedDefaults(db);
  storeTickerMap(db, tickers(), NOW);
  if (withInvestors) {
    seedInvestors(db, readInvestorSeed(), NOW);
    seedSampleStakeFilings(db, TODAY);
    seedSampleF13Filings(db, TODAY);
  }
  seedSample(db, TODAY);
  if (withInvestors) await seedSampleInvestorFilings(db, TODAY, null);
  return db;
}
/** What a row shows, minus the +1 badge (its score and breakdown) that new signals may now carry. */
const view = (db: ReturnType<typeof openDb>, f = DEFAULT_FILTERS) =>
  listSignals(db, { ...f, days: 400 }, TODAY).map((r) => ({
    ticker: r.ticker, owners: r.ownerNames, role: r.role, shares: r.shares, value: r.value, txn: r.txnDate, filed: r.filedAt, form: r.formType, source: r.source, plan: r.planKind, rt: r.roundTrip,
  }));

describe("the default Signals view is the pre-10e one", () => {
  it("the default filters are the watch list with watched-only on", () => {
    expect(parseFilters({})).toEqual(DEFAULT_FILTERS);
    expect(DEFAULT_FILTERS).toMatchObject({ sources: "watchlist", watchedOnly: true });
  });

  it("returns exactly the rows (same order) a database without any investor data returns", async () => {
    const before = await build(false);
    const after = await build(true);
    expect(view(before).length).toBeGreaterThan(0);
    expect(view(after)).toEqual(view(before));
    expect(view(after, { ...DEFAULT_FILTERS, hidePlan: false, hideRoundTrips: false })).toEqual(view(before, { ...DEFAULT_FILTERS, hidePlan: false, hideRoundTrips: false }));
  });

  it("the page reads its filters with parseFilters, so a bare or days-only URL is the default view", () => {
    expect(parseFilters({ days: "400" })).toEqual({ ...DEFAULT_FILTERS, days: 400 });
    expect(parseFilters({ source: "nope" }).sources).toBe("watchlist");
  });
});

describe("Watched only applies to the watch-list source only", () => {
  it("is ignored for investors and all: a removed company's watch-list signal appears under All, not under the default", async () => {
    const db = await build(true);
    const cik = db.prepare("SELECT cik FROM company WHERE ticker = 'ACMR'").pluck().get() as string;
    db.prepare("UPDATE company SET active = 0 WHERE cik = ?").run(cik);
    const has = (f: typeof DEFAULT_FILTERS) => listSignals(db, { ...f, days: 400 }, TODAY).some((r) => r.ticker === "ACMR");
    expect(has(DEFAULT_FILTERS)).toBe(false);
    expect(has({ ...DEFAULT_FILTERS, watchedOnly: false })).toBe(true);
    expect(has({ ...DEFAULT_FILTERS, sources: "all" })).toBe(true); // watched-only is on, but ignored
    const inv = listSignals(db, { ...DEFAULT_FILTERS, sources: "investor", days: 400 }, TODAY);
    expect(inv.length).toBeGreaterThan(0);
    expect(inv.every((r) => r.source === "investor")).toBe(true);
  });
});
