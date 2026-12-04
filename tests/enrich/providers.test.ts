import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "@/lib/config";
import { openDb } from "@/lib/db";
import { buildEnricher, buildPriceProvider } from "@/lib/enrich/providers";
import { loadEnrichment } from "@/lib/enrich/store";
import { seedSampleEnriched } from "@/lib/seed-sample";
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
    expect(buildPriceProvider(loadConfig({}), NOW).provider?.name).toBe("mock");
    expect(buildPriceProvider(loadConfig({ PRICE_PROVIDER: "none" }), NOW)).toMatchObject({ provider: null, note: expect.stringContaining("none") });
  });

  it("live mode skips the price half: default, mock (sample only), a named provider without a key, and one with a key", () => {
    expect(buildPriceProvider(live(), NOW)).toMatchObject({ provider: null });
    expect(buildPriceProvider(live({ PRICE_PROVIDER: "mock" }), NOW).note).toMatch(/only for the sample stack/);
    expect(buildPriceProvider(live({ PRICE_PROVIDER: "tiingo" }), NOW).note).toMatch(/PRICE_API_KEY is not set/);
    expect(buildPriceProvider(live({ PRICE_PROVIDER: "tiingo", PRICE_API_KEY: KEY }), NOW).note).toMatch(/not implemented yet/);
  });

  it("logs the reason once, and never the key", () => {
    const db = openDb(":memory:");
    const config = live({ PRICE_PROVIDER: "tiingo", PRICE_API_KEY: KEY });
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
    const enricher = buildEnricher(db, loadConfig({}), null, "http://127.0.0.1:1", NOW)!;
    await seedSampleEnriched(db, "2026-12-03", enricher);
    await enricher.idle();
    return { db, fetchSpy };
  }

  it("gives every seeded signal an enrichment row, with no network and nothing left waiting", async () => {
    const { db, fetchSpy } = await seeded();
    const signals = db.prepare("SELECT count(*) FROM signal").pluck().get() as number;
    const rows = db.prepare("SELECT status, count(*) AS n FROM enrichment GROUP BY status").all() as { status: string; n: number }[];
    expect(rows.reduce((n, r) => n + r.n, 0)).toBe(signals);
    expect(rows.map((r) => r.status).sort()).toEqual(["failed", "ok"]);
    expect(fetchSpy).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it("a made-up company's fresh signal is complete; older ones, and real companies' signals, have fundamentals only", async () => {
    const { db } = await seeded();
    const rows = db
      .prepare(
        `SELECT e.ticker, e.status, e.close, e.eps_ttm, e.error, f.filed_at, json_extract(e.reasons_json, '$.halves.price') AS price
         FROM enrichment e JOIN signal s ON s.id = e.signal_id JOIN filing f ON f.id = s.filing_id`,
      )
      .all() as { ticker: string | null; status: string; close: string | null; eps_ttm: string | null; error: string | null; filed_at: string; price: string }[];
    const fresh = rows.filter((r) => r.filed_at >= "2026-11-26");
    expect(fresh.length).toBeGreaterThan(0);
    for (const r of fresh) expect(r).toMatchObject({ status: "ok", price: "ok" });
    expect(fresh.every((r) => r.close !== null && r.eps_ttm !== null)).toBe(true);

    const old = rows.filter((r) => r.filed_at < "2026-11-26");
    expect(old.every((r) => r.close === null && r.price === "backfill_no_price")).toBe(true);
    const spg = rows.find((r) => r.ticker === "SPG")!; // a real company with a real companyfacts fixture
    expect(spg).toMatchObject({ status: "ok", error: null });
    expect(spg.eps_ttm).not.toBeNull();
    const noFacts = rows.filter((r) => r.status === "failed");
    expect(noFacts.length).toBeGreaterThan(0);
    expect(noFacts.every((r) => r.error === "facts:NoFactsError")).toBe(true);

    const late = db
      .prepare("SELECT s.id FROM signal s JOIN filing f ON f.id = s.filing_id WHERE f.accession_no = '9999999999-26-000016'")
      .pluck()
      .get() as number;
    expect(loadEnrichment(db, late)!.reasons.halves.price).toBe("backfill_no_price");
    vi.unstubAllGlobals();
  });
});
