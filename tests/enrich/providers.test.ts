import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "@/lib/config";
import { openDb } from "@/lib/db";
import { buildEnricher, buildPriceProvider } from "@/lib/enrich/providers";
import { seedSample, seedSampleEnriched } from "@/lib/seed-sample";
import { seedDefaults } from "@/lib/signals/rules";

const NOW = new Date("2026-12-03T15:00:00Z");
const KEY = "key-SECRET-abcdef123456";
let logs: string[];

beforeEach(() => {
  logs = [];
  vi.spyOn(console, "log").mockImplementation((...a) => void logs.push(a.join(" ")));
});
afterEach(() => vi.restoreAllMocks());

const live = (extra: Record<string, string> = {}) => loadConfig({ DATA_MODE: "live", SEC_USER_AGENT: "SignalPrismTest test@example.invalid", ...extra });

describe("config", () => {
  it("defaults: enabled, 10 s timeout, 30 s poll budget, no provider named", () => {
    const c = loadConfig({});
    expect(c).toMatchObject({ ENRICH_ENABLED: true, ENRICH_TIMEOUT_MS: 10_000, ENRICH_POLL_BUDGET_MS: 30_000 });
    expect(c.PRICE_PROVIDER).toBeUndefined();
    expect(loadConfig({ ENRICH_ENABLED: "false", ENRICH_TIMEOUT_MS: "250", ENRICH_POLL_BUDGET_MS: "0" })).toMatchObject({
      ENRICH_ENABLED: false, ENRICH_TIMEOUT_MS: 250, ENRICH_POLL_BUDGET_MS: 0,
    });
  });

  it("a missing key or an unusable provider never refuses to start", () => {
    expect(() => live()).not.toThrow();
    expect(() => live({ PRICE_PROVIDER: "tiingo" })).not.toThrow();
    expect(() => live({ PRICE_PROVIDER: "mock" })).not.toThrow();
  });
});

describe("price provider choice", () => {
  it("mock mode uses the mock provider unless it is turned off", () => {
    const db = openDb(":memory:");
    expect(buildPriceProvider(loadConfig({}), NOW, db).provider?.name).toBe("mock");
    expect(buildPriceProvider(loadConfig({ PRICE_PROVIDER: "none" }), NOW, openDb(":memory:"))).toMatchObject({ provider: null, note: expect.stringContaining("none") });
  });

  it("live mode skips the price half: default, mock (sample only), a named provider without a key, and one with a key", () => {
    const db = openDb(":memory:");
    expect(buildPriceProvider(live(), NOW, db)).toMatchObject({ provider: null });
    expect(buildPriceProvider(live({ PRICE_PROVIDER: "mock" }), NOW, db).note).toMatch(/only for the sample stack/);
    expect(buildPriceProvider(live({ PRICE_PROVIDER: "tiingo" }), NOW, db).note).toMatch(/PRICE_API_KEY is not set/);
    const tiingo = buildPriceProvider(live({ PRICE_PROVIDER: "tiingo", PRICE_API_KEY: KEY }), NOW, db);
    expect(tiingo).toMatchObject({ note: null });
    expect(tiingo.provider?.name).toBe("tiingo");
    expect(JSON.stringify(tiingo)).not.toContain(KEY);
    expect(buildPriceProvider(live({ PRICE_PROVIDER: "other", PRICE_API_KEY: KEY }), NOW, db).note).toMatch(/not a supported provider/);
  });

  it("an unknown PRICE_PROVIDER value (say, a pasted key) never appears in the note or the log", () => {
    const pasted = "9f2c4e7a1b8d03a65c9e2f4b7d1a8c30";
    const generic = "price half off: PRICE_PROVIDER is not a supported provider (supported: tiingo)";
    const cases: Record<string, string>[] = [{ PRICE_PROVIDER: pasted }, { PRICE_PROVIDER: pasted, PRICE_API_KEY: KEY }];
    for (const env of cases) {
      const config = live(env);
      const setup = buildPriceProvider(config, NOW, openDb(":memory:"));
      expect(setup).toEqual({ provider: null, note: generic });
      expect(JSON.stringify(setup).toLowerCase()).not.toContain(pasted);
      buildEnricher(openDb(":memory:"), config, null, "http://127.0.0.1:1");
    }
    expect(logs.join("\n").toLowerCase()).not.toContain(pasted);
    expect(logs.join("\n")).toContain(generic);
  });

  it("known names are still named in their notes", () => {
    const db = openDb(":memory:");
    expect(buildPriceProvider(live({ PRICE_PROVIDER: "none" }), NOW, db).note).toBe("price half off: PRICE_PROVIDER is none");
    expect(buildPriceProvider(live({ PRICE_PROVIDER: "mock" }), NOW, db).note).toBe("price half off: PRICE_PROVIDER=mock is only for the sample stack");
    expect(buildPriceProvider(live({ PRICE_PROVIDER: "Tiingo" }), NOW, db).note).toBe('price half off: PRICE_API_KEY is not set for provider "tiingo"');
  });

  it("logs the reason once, and never the key", () => {
    const db = openDb(":memory:");
    // logOnce dedups per process, so this uses a note no other test logs.
    const config = live({ PRICE_PROVIDER: "mock", PRICE_API_KEY: KEY });
    buildEnricher(db, config, null, "http://127.0.0.1:1");
    buildEnricher(db, config, null, "http://127.0.0.1:1");
    const lines = logs.filter((l) => l.includes("price half off"));
    expect(lines).toHaveLength(1);
    expect(logs.join("\n")).not.toContain(KEY);
  });

  it("ENRICH_ENABLED=false builds no enricher", () => {
    expect(buildEnricher(openDb(":memory:"), loadConfig({ ENRICH_ENABLED: "false" }), null, "")).toBeNull();
  });
});

describe("the sample stack", () => {
  async function seeded() {
    const fetchSpy = vi.fn(() => {
      throw new Error("the sample stack must not use the network");
    });
    vi.stubGlobal("fetch", fetchSpy);
    const db = openDb(":memory:");
    seedDefaults(db);
    const enricher = buildEnricher(db, loadConfig({ ENRICH_PRICE_WINDOW_DAYS: "400" }), null, "http://127.0.0.1:1", NOW)!; // as in docker/compose.yaml
    await seedSampleEnriched(db, "2026-12-03", enricher);
    await enricher.idle();
    return { db, fetchSpy };
  }

  it("gives every seeded signal an enrichment row, with no network and nothing left waiting", async () => {
    const { db, fetchSpy } = await seeded();
    // Plan buys are never enriched.
    const signals = db.prepare("SELECT count(*) FROM signal WHERE plan_kind IS NULL").pluck().get() as number;
    expect(db.prepare("SELECT count(*) FROM signal WHERE plan_kind IS NOT NULL").pluck().get()).toBeGreaterThan(0);
    const statuses = db.prepare("SELECT DISTINCT status FROM enrichment ORDER BY status").pluck().all();
    expect(db.prepare("SELECT count(*) FROM enrichment").pluck().get()).toBe(signals);
    expect(statuses).not.toContain("timeout");
    expect(statuses).toEqual(expect.arrayContaining(["ok", "partial"]));
    expect(fetchSpy).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it("with the sample's 400-day window every signal with a ticker gets the price half; real companies have no sample prices", async () => {
    const { db } = await seeded();
    const rows = db
      .prepare("SELECT e.ticker, e.status, e.close, e.eps_ttm, e.error, e.reasons_json FROM enrichment e")
      .all() as { ticker: string | null; status: string; close: string | null; eps_ttm: string | null; error: string | null; reasons_json: string }[];
    const halves = (r: { reasons_json: string }) => JSON.parse(r.reasons_json).halves as { fundamentals: string; price: string };
    expect(rows.every((r) => halves(r).price !== "backfill_no_price")).toBe(true);

    const acme = rows.filter((r) => r.ticker === "ACMR");
    expect(acme.length).toBeGreaterThan(0);
    expect(acme.every((r) => r.status === "ok" && r.close !== null && r.eps_ttm !== null)).toBe(true);

    // A real company: fundamentals from its real fixture, but no sample prices (partial, with the mock's not_found).
    // (Simon's seeded buy is a DRIP plan buy, which is not enriched at all.)
    const cat = rows.find((r) => r.ticker === "CAT")!;
    expect(cat).toMatchObject({ status: "partial", close: null, error: "price:PriceProviderError:not_found" });
    expect(cat.eps_ttm).not.toBeNull();
    expect(rows.find((r) => r.ticker === "SPG")).toBeUndefined();

    // GSBD has a real fixture too; the signal with no ticker has neither prices nor facts.
    expect(rows.find((r) => r.ticker === "GSBD")!.eps_ttm).not.toBeNull();
    const noTicker = rows.find((r) => r.ticker === null)!;
    expect(halves(noTicker).price).toBe("no_ticker");
    expect(halves(noTicker).fundamentals).toBe("no_facts");
    vi.unstubAllGlobals();
  });

  it("with the default 7-day window only fresh signals have prices", async () => {
    vi.stubGlobal("fetch", vi.fn());
    const db = openDb(":memory:");
    seedDefaults(db);
    const enricher = buildEnricher(db, loadConfig({}), null, "http://127.0.0.1:1", NOW)!;
    await seedSampleEnriched(db, "2026-12-03", enricher);
    const withPrice = db.prepare("SELECT count(*) FROM enrichment WHERE close IS NOT NULL").pluck().get() as number;
    const total = db.prepare("SELECT count(*) FROM enrichment").pluck().get() as number;
    expect(withPrice).toBeGreaterThan(0);
    expect(withPrice).toBeLessThan(total / 2);
    vi.unstubAllGlobals();
  });
});

describe("a sample database from before enrichment heals itself", () => {
  it("fillMissing enriches signals without a row, once, with no network", async () => {
    vi.stubGlobal("fetch", vi.fn());
    const db = openDb(":memory:");
    seedDefaults(db);
    const enricher = buildEnricher(db, loadConfig({ ENRICH_PRICE_WINDOW_DAYS: "400" }), null, "http://127.0.0.1:1", NOW)!;
    seedSample(db, "2026-12-03"); // the old seed: signals, no enrichment
    expect(db.prepare("SELECT count(*) FROM enrichment").pluck().get()).toBe(0);
    const signals = db.prepare("SELECT count(*) FROM signal WHERE superseded_by_filing_id IS NULL AND plan_kind IS NULL").pluck().get();
    expect(await enricher.fillMissing(new Date("2026-12-03T12:00:00Z"))).toBe(signals);
    expect(db.prepare("SELECT count(*) FROM enrichment").pluck().get()).toBe(signals);
    expect(await enricher.fillMissing(new Date("2026-12-03T12:00:00Z"))).toBe(0);
    vi.unstubAllGlobals();
  });
});
