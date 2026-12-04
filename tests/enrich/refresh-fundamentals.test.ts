import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { openDb } from "@/lib/db";
import {
  countMissing, formatPlan, formatRefreshPlan, formatRefreshReport, formatReport, planEnrichMissing, planRefreshFundamentals,
  runEnrichMissing, runRefreshFundamentals,
} from "@/lib/enrich/enrich-missing";
import { SecFactsSource } from "@/lib/enrich/facts-source";
import { Enricher } from "@/lib/enrich/service";
import { loadEnrichment, saveEnrichment, type EnrichmentRow } from "@/lib/enrich/store";
import { ingestFiling } from "@/lib/ingest";
import { seedDefaults } from "@/lib/signals/rules";
import { upsertCompany } from "@/lib/store/companies";
import { FakeSec, testClient } from "../poll/fake-sec";
import { fixtureXml } from "../sec/fixtures";
import { TestPrices } from "./fake-prices";

const fake = new FakeSec();
beforeAll(() => fake.start());
afterAll(() => fake.stop());
beforeEach(() => {
  fake.rules = [];
  fake.requests = [];
  fake.bodies.clear();
  fake.bodies.set(
    `/api/xbrl/companyfacts/CIK0009100101.json`,
    readFileSync(join(process.cwd(), "tests", "fixtures", "companyfacts", "synthetic_raw", "foreign_ifrs.json"), "utf8"),
  );
});

const ACME = "0009000001";
const NGIN = "0009000021";
const MERIDIAN = "0009100101";
const NOW = new Date("2026-11-06T15:00:00Z");
const factsCalls = () => fake.paths("companyfacts").length;

/** A 0.3.0-era row: price half stored, fundamentals half "no earnings-per-share data". */
const oldRow = (signalId: number, cik: string, ticker: string): EnrichmentRow => ({
  signalId, cik, ticker, asOf: "2026-10-01T12:00:00.000Z", close: "10.5000", closeDate: "2026-09-30", dma200: "9.0000",
  pctVsDma: "16.6667", high52w: "12.0000", low52w: "8.0000", pos52w: "62.5000", epsTtm: null, epsBasis: null, epsQ4Derived: false,
  peTtm: null, peAtInsiderPrice: null, bvps: null, equityTag: null, equityIncludesNci: null, pb: null, fundamentalsPeriodEnd: null,
  priceSource: "tiingo", status: "partial",
  reasons: {
    fields: { close: null, pct_vs_dma: null, eps_ttm: "no_eps_facts", pe_ttm: "no_eps_facts", pe_at_insider_price: "no_eps_facts", bvps: "no_equity", pb: "no_equity" },
    halves: { fundamentals: "ok", price: "ok" },
  },
  error: null,
});

function setup() {
  const db = openDb(":memory:");
  seedDefaults(db);
  upsertCompany(db, { cik: ACME, ticker: "ACMR", name: "Acme Robotics Corp", source: "in_manual" }, "2026-11-01");
  upsertCompany(db, { cik: NGIN, ticker: "NGIN", name: "Northgate Instruments Inc", source: "in_manual" }, "2026-11-01");
  upsertCompany(db, { cik: MERIDIAN, ticker: "MOPTF", name: "Meridian Optoelectronics Co", source: "in_manual" }, "2026-11-01");
  const { client } = testClient();
  const enricher = new Enricher({
    db, facts: new SecFactsSource(client, fake.url), price: new TestPrices(), timeoutMs: 5000, pollBudgetMs: 30_000, log: () => undefined,
  });
  const ingest = (file: string, acc: string, cik: string) =>
    ingestFiling(db, { accession: acc, issuerCik: cik, filedAt: "2026-10-01", xml: fixtureXml(file) }, { now: NOW }).signalIds[0];
  const foreign = ingest("synthetic_foreign_issuer.xml", "F-1", MERIDIAN);
  const acme = ingest("synthetic_ceo_multi_p.xml", "T-1", ACME);
  const plan = ingest("synthetic_espp.xml", "P-1", NGIN);
  // 0.3.0 cached the foreign issuer's facts with no tags (the old trim dropped everything it could not read).
  db.prepare("INSERT INTO company_facts_cache (cik, fetched_at, facts_json, trim_version) VALUES (?, ?, ?, NULL)")
    .run(MERIDIAN, "2026-10-01T12:00:00.000Z", JSON.stringify({ cik: MERIDIAN, entityName: "Meridian", tags: {} }));
  saveEnrichment(db, oldRow(foreign, MERIDIAN, "MOPTF"));
  saveEnrichment(db, oldRow(acme, ACME, "ACMR"));
  saveEnrichment(db, oldRow(plan, NGIN, "NGIN")); // a plan buy's row left over from 0.3.0
  return { db, enricher, foreign, acme, plan };
}

describe("--refresh-fundamentals", () => {
  it("recomputes only the fundamentals half under the new rules and leaves every price field and as_of alone", async () => {
    const c = setup();
    const before = loadEnrichment(c.db, c.foreign)!;
    const report = await runRefreshFundamentals(c.db, c.enricher, NOW, "MOPTF");
    expect(report).toMatchObject({ considered: 1, changed: 1, secCalls: 1, pausedUntil: null });

    const after = loadEnrichment(c.db, c.foreign)!;
    expect(after.reasons.halves).toEqual({ fundamentals: "foreign_filer_unsupported", price: "ok" });
    expect(after.reasons.fields).toMatchObject({ eps_ttm: "foreign_filer_unsupported", bvps: "foreign_filer_unsupported", pe_ttm: "foreign_filer_unsupported" });
    expect(after.status).toBe("ok"); // the not-applicable half no longer counts against the row
    for (const k of ["asOf", "ticker", "close", "closeDate", "dma200", "pctVsDma", "high52w", "low52w", "pos52w", "priceSource"] as const) {
      expect(after[k], k).toBe(before[k]);
    }
    expect(after.reasons.halves.price).toBe(before.reasons.halves.price);
    expect(after.reasons.fields.close).toBe(before.reasons.fields.close);
    expect(factsCalls()).toBe(1);
    expect(fake.paths("companyfacts")[0]).toContain(MERIDIAN);
  });

  it("refetches facts only where the cache is due: a second run uses the cache and changes nothing", async () => {
    const c = setup();
    await runRefreshFundamentals(c.db, c.enricher, NOW, "MOPTF");
    const again = await runRefreshFundamentals(c.db, c.enricher, NOW, "MOPTF");
    expect(again).toMatchObject({ considered: 1, changed: 0, secCalls: 0 });
    expect(factsCalls()).toBe(1);
  });

  it("filters by ticker (signal ticker, case-insensitive) and never touches other rows; `all` takes every non-plan row", async () => {
    const c = setup();
    const acmeBefore = loadEnrichment(c.db, c.acme)!;
    await runRefreshFundamentals(c.db, c.enricher, NOW, "moptf");
    expect(loadEnrichment(c.db, c.acme)).toEqual(acmeBefore);

    expect(c.enricher.refreshTargets("all").map((t) => t.id).sort()).toEqual([c.foreign, c.acme].sort());
    const planBefore = loadEnrichment(c.db, c.plan)!;
    await runRefreshFundamentals(c.db, c.enricher, NOW, "all");
    expect(loadEnrichment(c.db, c.plan)).toEqual(planBefore); // plan rows are never recomputed
    expect(loadEnrichment(c.db, c.acme)!.reasons.halves.fundamentals).toBe("ok"); // ACMR facts exist: now computed
    expect(loadEnrichment(c.db, c.acme)!.epsTtm).not.toBeNull();
    expect(loadEnrichment(c.db, c.acme)!.close).toBe("10.5000");
  });

  it("--dry-run estimates the SEC requests from the database alone, and drops to 0 once the cache is current", async () => {
    const c = setup();
    const plan = planRefreshFundamentals(c.db, c.enricher, NOW, "MOPTF");
    expect(plan).toMatchObject({ rows: 1, issuers: 1, secCalls: 1 });
    const text = formatRefreshPlan(plan, "MOPTF").join("\n");
    expect(text).toContain("estimated SEC requests: 1");
    expect(text).toContain("estimated price requests: 0");
    expect(fake.requests).toHaveLength(0);
    expect(loadEnrichment(c.db, c.foreign)!.reasons.halves.fundamentals).toBe("ok"); // nothing written

    await runRefreshFundamentals(c.db, c.enricher, NOW, "MOPTF");
    expect(planRefreshFundamentals(c.db, c.enricher, NOW, "MOPTF").secCalls).toBe(0);
    expect(formatRefreshReport({ considered: 1, changed: 1, secCalls: 1, pausedUntil: null })[0]).toBe("recomputed the fundamentals of 1 row: 1 changed, 1 SEC request(s)");
  });

  it("stops on a SEC pause and leaves the rows as they were", async () => {
    const c = setup();
    fake.rules = [{ match: "companyfacts", status: 403, times: 99 }];
    const { client } = testClient();
    for (let i = 0; i < 2; i++) await client.get(`${fake.url}/api/xbrl/companyfacts/CIK${ACME}.json`).catch(() => undefined);
    const e = new Enricher({ db: c.db, facts: new SecFactsSource(client, fake.url), price: new TestPrices(), timeoutMs: 5000, pollBudgetMs: 30_000, log: () => undefined });
    const before = loadEnrichment(c.db, c.foreign)!;
    const report = await runRefreshFundamentals(c.db, e, NOW, "MOPTF");
    expect(report.pausedUntil).not.toBeNull();
    expect(loadEnrichment(c.db, c.foreign)).toEqual(before);
  });
});

describe("plan purchases are reported separately", () => {
  it("not in 'missing in all', named on their own line in the dry run and the report", async () => {
    const db = openDb(":memory:");
    seedDefaults(db);
    upsertCompany(db, { cik: ACME, ticker: "ACMR", name: "Acme Robotics Corp", source: "in_manual" }, "2026-11-01");
    upsertCompany(db, { cik: NGIN, ticker: "NGIN", name: "Northgate Instruments Inc", source: "in_manual" }, "2026-11-01");
    ingestFiling(db, { accession: "T-1", issuerCik: ACME, filedAt: "2026-11-06", xml: fixtureXml("synthetic_ceo_multi_p.xml") }, { now: NOW });
    for (const [file, acc] of [["synthetic_espp.xml", "P-1"], ["synthetic_drip.xml", "P-2"]] as const) {
      ingestFiling(db, { accession: acc, issuerCik: NGIN, filedAt: "2026-11-06", xml: fixtureXml(file) }, { now: NOW });
    }
    const { client } = testClient();
    const enricher = new Enricher({ db, facts: new SecFactsSource(client, fake.url), price: new TestPrices(), timeoutMs: 5000, pollBudgetMs: 30_000, log: () => undefined });

    expect(countMissing(db)).toBe(1);
    expect(enricher.planSignalCount()).toBe(2);
    const dry = formatPlan(planEnrichMissing(db, enricher, NOW, 25), countMissing(db), enricher.planSignalCount());
    expect(dry[0]).toContain("of 1 missing in all");
    expect(dry).toContain("2 plan purchases skipped (never enriched)");

    const report = await runEnrichMissing(db, enricher, NOW, 25, () => undefined);
    expect(report.planSkipped).toBe(2);
    expect(formatReport(report)).toContain("2 plan purchases skipped (never enriched)");
    expect(formatPlan(planEnrichMissing(db, enricher, NOW, 25), 0, 1)).toContain("1 plan purchase skipped (never enriched)");
    expect(formatReport({ considered: 0, enriched: 0, skipped: 0, statuses: {}, pausedUntil: null, planSkipped: 0 }).join("\n")).not.toContain("plan purchase");
  });
});
