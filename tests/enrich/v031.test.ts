import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { openDb } from "@/lib/db";
import { planEnrichMissing } from "@/lib/enrich/enrich-missing";
import { FACTS_ABSENT_MAX_AGE_MS, ensureFacts, factsAbsentAt, factsRequestNeeded } from "@/lib/enrich/facts-cache";
import { halfNotices, PLAN_PURCHASE_TEXT, REASON_TEXT } from "@/lib/enrich/display";
import { SecFactsSource } from "@/lib/enrich/facts-source";
import { pickPriceTicker } from "@/lib/enrich/price-ticker";
import { Enricher } from "@/lib/enrich/service";
import { loadEnrichment } from "@/lib/enrich/store";
import { ingestFiling } from "@/lib/ingest";
import { storeTickerExchanges } from "@/lib/sec/ticker-map";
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
});

const ACME = "0009000001";
const NGIN = "0009000021";
const MERIDIAN = "0009100101";
const NOW = new Date("2026-11-06T15:00:00Z");
const FRESH = "2026-11-06";
const DAY = 86_400_000;

function setup() {
  const db = openDb(":memory:");
  seedDefaults(db);
  upsertCompany(db, { cik: ACME, ticker: "ACMR", name: "Acme Robotics Corp", source: "in_manual" }, "2026-11-01");
  upsertCompany(db, { cik: NGIN, ticker: "NGIN", name: "Northgate Instruments Inc", source: "in_manual" }, "2026-11-01");
  upsertCompany(db, { cik: MERIDIAN, ticker: "MOPTF", name: "Meridian Optoelectronics Co", source: "in_manual" }, "2026-11-01");
  const prices = new TestPrices();
  const { client } = testClient();
  const enricher = new Enricher({
    db, facts: new SecFactsSource(client, fake.url), price: prices, timeoutMs: 5000, pollBudgetMs: 30_000, log: () => undefined,
  });
  return { db, prices, enricher, client };
}
type Ctx = ReturnType<typeof setup>;

async function ingest(c: Ctx, file: string, accession: string, cik: string, filedAt = FRESH) {
  const xml = fixtureXml(file);
  const enrich = await c.enricher.prepare({ filedAt, xml, now: NOW });
  return ingestFiling(c.db, { accession, issuerCik: cik, filedAt, xml }, { now: NOW, enrich });
}
const factsCalls = () => fake.paths("companyfacts").length;
const enrichmentRows = (c: Ctx) => c.db.prepare("SELECT count(*) FROM enrichment").pluck().get() as number;

describe("companyfacts 404 is terminal, not a failure (closed-end funds)", () => {
  beforeEach(() => {
    fake.rules = [{ match: "companyfacts", status: 404, times: 99 }];
  });

  it("an otherwise-ok row stays ok: the fundamentals half is not applicable, with no error", async () => {
    const c = setup();
    const r = await ingest(c, "synthetic_ceo_multi_p.xml", "T-1", ACME);
    const e = loadEnrichment(c.db, r.signalIds[0])!;
    expect(e.status).toBe("ok");
    expect(e.error).toBeNull();
    expect(e.reasons.halves).toEqual({ fundamentals: "no_sec_facts", price: "ok" });
    expect(e.reasons.fields).toMatchObject({ eps_ttm: "no_sec_facts", pe_ttm: "no_sec_facts", pb: "no_sec_facts", bvps: "no_sec_facts" });
    expect(e.close).not.toBeNull(); // the price half is unaffected
    expect(factsCalls()).toBe(1);
  });

  it("is cached per CIK for 30 days: no retry before, one request after", async () => {
    const c = setup();
    const src = new SecFactsSource(c.client, fake.url);
    expect(await ensureFacts(c.db, src, ACME, NOW, null)).toMatchObject({ absent: true, error: null });
    expect(factsAbsentAt(c.db, ACME)).toBe(NOW.toISOString());
    expect(factsCalls()).toBe(1);

    const later = (ms: number) => new Date(NOW.getTime() + ms);
    // A newer periodic filing does not reopen it either.
    expect(await ensureFacts(c.db, src, ACME, later(FACTS_ABSENT_MAX_AGE_MS - DAY), "10-K-NEW")).toMatchObject({ absent: true });
    expect(factsRequestNeeded(c.db, ACME, later(FACTS_ABSENT_MAX_AGE_MS - DAY))).toBe(false);
    expect(factsCalls()).toBe(1);

    expect(factsRequestNeeded(c.db, ACME, later(FACTS_ABSENT_MAX_AGE_MS + 1000))).toBe(true);
    await ensureFacts(c.db, src, ACME, later(FACTS_ABSENT_MAX_AGE_MS + 1000), null);
    expect(factsCalls()).toBe(2);
  });

  it("never enters the 30-minute retry cool-down: the batch fill spends no second request and skips nothing", async () => {
    const c = setup();
    ingestFiling(c.db, { accession: "T-1", issuerCik: ACME, filedAt: FRESH, xml: fixtureXml("synthetic_ceo_multi_p.xml") }, { now: NOW });
    const first = await c.enricher.fillMissingBatch(NOW);
    expect(first).toMatchObject({ considered: 1, enriched: 1, skipped: 0, statuses: { ok: 1 } });
    c.db.prepare("DELETE FROM enrichment").run();
    const second = await c.enricher.fillMissingBatch(NOW);
    expect(second).toMatchObject({ considered: 1, enriched: 1, skipped: 0 });
    expect(factsCalls()).toBe(1);
  });

  it("a real success later clears the absent mark; a 500 is still a failure", async () => {
    const c = setup();
    const src = new SecFactsSource(c.client, fake.url);
    await ensureFacts(c.db, src, ACME, NOW, null);
    fake.rules = [];
    const after = new Date(NOW.getTime() + FACTS_ABSENT_MAX_AGE_MS + 1000);
    expect(await ensureFacts(c.db, src, ACME, after, null)).toMatchObject({ refreshed: true });
    expect(factsAbsentAt(c.db, ACME)).toBeNull();

    fake.rules = [{ match: "companyfacts", status: 500, times: 99 }];
    await expect(ensureFacts(c.db, src, "0000000500", NOW, null)).rejects.toThrow();
    expect(factsAbsentAt(c.db, "0000000500")).toBeNull();
  });

  it("says so on the card in words", () => {
    const e = { reasons: { halves: { fundamentals: "no_sec_facts", price: "ok" } } } as Parameters<typeof halfNotices>[0];
    expect(halfNotices(e, { sample: false, windowDays: 7 }).fundamentals).toBe("SEC has no financial data for this issuer (common for funds)");
    expect(REASON_TEXT.no_sec_facts).toBe("SEC has no financial data for this issuer (common for funds)");
  });
});

describe("foreign issuers (IFRS, non-US currency)", () => {
  const rawForeign = () => readFileSync(join(process.cwd(), "tests", "fixtures", "companyfacts", "synthetic_raw", "foreign_ifrs.json"), "utf8");

  it("are not computed: reason foreign_filer_unsupported, no conversion, and the card says why", async () => {
    fake.bodies.set(`/api/xbrl/companyfacts/CIK${MERIDIAN}.json`, rawForeign());
    const c = setup();
    const r = await ingest(c, "synthetic_foreign_issuer.xml", "F-1", MERIDIAN);
    const e = loadEnrichment(c.db, r.signalIds[0])!;
    expect(e.reasons.halves.fundamentals).toBe("foreign_filer_unsupported");
    expect(e.epsTtm).toBeNull();
    expect(e.pb).toBeNull();
    // (P/E and P/B also lack a price here: the mock has none for this made-up ticker; EPS and BVPS carry the reason.)
    expect(e.reasons.fields).toMatchObject({ eps_ttm: "foreign_filer_unsupported", bvps: "foreign_filer_unsupported" });
    expect(halfNotices(e, { sample: false, windowDays: 7 }).fundamentals).toBe("Reports under IFRS in a non-US currency; P/E and P/B not computed");
    expect(e.error ?? "").not.toContain("facts:"); // not a fetch failure
  });

  it("the same issuer's cached facts, fetched once, are flagged foreign", async () => {
    fake.bodies.set(`/api/xbrl/companyfacts/CIK${MERIDIAN}.json`, rawForeign());
    const c = setup();
    await ensureFacts(c.db, new SecFactsSource(c.client, fake.url), MERIDIAN, NOW, null);
    const cached = JSON.parse(c.db.prepare("SELECT facts_json FROM company_facts_cache WHERE cik = ?").pluck().get(MERIDIAN) as string);
    expect(cached).toMatchObject({ foreign: true, tags: expect.not.objectContaining({ "us-gaap:EarningsPerShareDiluted": expect.anything() }) });
    expect(c.db.prepare("SELECT trim_version FROM company_facts_cache WHERE cik = ?").pluck().get(MERIDIAN)).toBe(2);
  });

  it("a cache from before 0.3.1 with no tags is fetched once more; one with the new trim is not", () => {
    const { db } = setup();
    const put = (v: number | null) => {
      db.prepare("DELETE FROM company_facts_cache").run();
      db.prepare("INSERT INTO company_facts_cache (cik, fetched_at, last_periodic_accession, facts_json, trim_version) VALUES (?, ?, NULL, ?, ?)")
        .run(MERIDIAN, NOW.toISOString(), JSON.stringify({ cik: MERIDIAN, entityName: "X", tags: {} }), v);
    };
    put(null);
    expect(factsRequestNeeded(db, MERIDIAN, NOW)).toBe(true);
    put(2);
    expect(factsRequestNeeded(db, MERIDIAN, NOW)).toBe(false);
  });
});

describe("price ticker of an issuer with several tickers", () => {
  function map(db: ReturnType<typeof openDb>, cik: string, tickers: string[]) {
    for (const t of tickers) db.prepare("INSERT INTO ticker_map (cik, ticker, name, updated_at) VALUES (?, ?, 'x', '2026-11-01')").run(cik, t);
  }
  const exchanges = (db: ReturnType<typeof openDb>, rows: [string, string][]) =>
    storeTickerExchanges(db, JSON.stringify({ fields: ["cik", "name", "ticker", "exchange"], data: rows.map(([t, x]) => [1, "x", t, x]) }));

  it("prefers the exchange-listed line from the exchange file", () => {
    const db = openDb(":memory:");
    map(db, "0000000001", ["TSM", "TSMWF"]);
    exchanges(db, [["TSM", "NYSE"], ["TSMWF", "OTC"]]);
    expect(pickPriceTicker(db, "0000000001", "TSMWF")).toBe("TSM");
    expect(pickPriceTicker(db, "0000000001", "TSM")).toBe("TSM");
  });

  it("works for a listed line whose name has no F or Y shape, and keeps the signal's own ticker when both are listed", () => {
    const db = openDb(":memory:");
    map(db, "0000000002", ["ABCD", "ABCDE"]);
    exchanges(db, [["ABCD", "Nasdaq"], ["ABCDE", "OTC"]]);
    expect(pickPriceTicker(db, "0000000002", "ABCDE")).toBe("ABCD");
    map(db, "0000000003", ["GOOG", "GOOGL"]);
    exchanges(db, [["GOOG", "Nasdaq"], ["GOOGL", "Nasdaq"]]);
    expect(pickPriceTicker(db, "0000000003", "GOOGL")).toBe("GOOGL");
  });

  it("falls back to the five-letter F/Y shape only for tickers the exchange file has no entry for", () => {
    const db = openDb(":memory:");
    map(db, "0000000004", ["TSM", "TSMWF"]);
    expect(pickPriceTicker(db, "0000000004", "TSMWF")).toBe("TSM"); // no exchange file loaded at all
    map(db, "0000000005", ["ZZZZY", "ZZZ"]);
    exchanges(db, [["ZZZZY", "Nasdaq"]]); // the file lists only the Y-shaped one: its entry wins over the shape
    expect(pickPriceTicker(db, "0000000005", "ZZZ")).toBe("ZZZZY");
    // Nothing better known: keep the signal's own, never invent one, never pick a preferred line.
    map(db, "0000000006", ["QQQQF", "QQQQ-P"]);
    expect(pickPriceTicker(db, "0000000006", "QQQQF")).toBe("QQQQF");
    expect(pickPriceTicker(db, "0000000006", null)).toBeNull();
  });

  it("the enrichment prices the listed line and stores it as the row's ticker", async () => {
    fake.bodies.set(`/api/xbrl/companyfacts/CIK${MERIDIAN}.json`, readFileSync(join(process.cwd(), "tests", "fixtures", "companyfacts", "synthetic_raw", "foreign_ifrs.json"), "utf8"));
    const c = setup();
    map(c.db, MERIDIAN, ["MOPT", "MOPTF"]);
    exchanges(c.db, [["MOPT", "Nasdaq"], ["MOPTF", "OTC"]]);
    const r = await ingest(c, "synthetic_foreign_issuer.xml", "F-2", MERIDIAN);
    expect(loadEnrichment(c.db, r.signalIds[0])!.ticker).toBe("MOPT");
    expect(new Set(c.prices.tickers)).toEqual(new Set(["MOPT"])); // never MOPTF
  });
});

describe("plan buys are not enriched", () => {
  it("an ESPP signal gets no row, no SEC request and no price request", async () => {
    const c = setup();
    const r = await ingest(c, "synthetic_espp.xml", "P-1", NGIN);
    expect(r.signalIds).toHaveLength(1);
    expect(c.db.prepare("SELECT plan_kind FROM signal").pluck().get()).toBe("espp");
    expect(enrichmentRows(c)).toBe(0);
    expect(factsCalls()).toBe(0);
    expect(c.prices.calls).toBe(0);
  });

  it("a DRIP signal likewise; a filing with a discretionary line next to plan lines is still enriched", async () => {
    const c = setup();
    await ingest(c, "synthetic_drip.xml", "P-2", NGIN);
    expect(enrichmentRows(c)).toBe(0);
    const mixed = await ingest(c, "synthetic_espp_mixed.xml", "P-3", NGIN);
    expect(c.db.prepare("SELECT plan_kind FROM signal WHERE id = ?").pluck().get(mixed.signalIds[0])).toBeNull();
    expect(loadEnrichment(c.db, mixed.signalIds[0])).not.toBeNull();
  });

  it("are not counted as missing, not enriched by the batch fill and left out of the enrich-missing estimate", async () => {
    const c = setup();
    for (const [file, acc, cik] of [["synthetic_espp.xml", "P-1", NGIN], ["synthetic_drip.xml", "P-2", NGIN], ["synthetic_ceo_multi_p.xml", "T-1", ACME]] as const) {
      ingestFiling(c.db, { accession: acc, issuerCik: cik, filedAt: FRESH, xml: fixtureXml(file) }, { now: NOW });
    }
    expect(c.db.prepare("SELECT count(*) FROM signal").pluck().get()).toBe(3);
    expect(c.enricher.missingSignals(NOW)).toHaveLength(1);
    const plan = planEnrichMissing(c.db, c.enricher, NOW, 25);
    expect(plan.lines).toHaveLength(1);
    expect(plan.secCalls).toBe(1);
    const report = await c.enricher.fillMissingBatch(NOW);
    expect(report).toMatchObject({ considered: 1, enriched: 1 });
    expect(enrichmentRows(c)).toBe(1);
    expect(fake.paths("companyfacts").every((p) => p.includes(ACME.slice(1)))).toBe(true);
    expect(c.enricher.enrichSignal(c.db.prepare("SELECT id FROM signal WHERE plan_kind IS NOT NULL").pluck().get() as number, { asOf: NOW.toISOString() })).toBeNull();
    expect(enrichmentRows(c)).toBe(1);
  });

  it("the card text for them is fixed", () => {
    expect(PLAN_PURCHASE_TEXT).toBe("Plan purchase: valuation not computed");
  });
});
