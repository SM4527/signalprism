import { beforeAll, describe, expect, it } from "vitest";
import { GET as signals } from "@/app/api/mcp/signals/route";
import { GET as ticker } from "@/app/api/mcp/ticker/[symbol]/route";
import { loadConfig } from "@/lib/config";
import { getDb } from "@/lib/db";
import { buildEnricher } from "@/lib/enrich/providers";
import { EnrichmentItem, SignalsResponse, TickerResponse } from "@/lib/mcp/schemas";
import { seedSampleEnriched } from "@/lib/seed-sample";
import { seedDefaults } from "@/lib/signals/rules";
import { stubConfigEnv } from "../env";
import { req } from "./helpers";

const today = new Date().toISOString().slice(0, 10);

beforeAll(async () => {
  stubConfigEnv({ DB_PATH: ":memory:" });
  const db = getDb(":memory:");
  seedDefaults(db);
  // The sample stack's setup: mock facts and prices, every filing inside the price window.
  const enricher = buildEnricher(db, loadConfig({ ENRICH_PRICE_WINDOW_DAYS: "400" }), null, "http://127.0.0.1:1")!;
  await seedSampleEnriched(db, today, enricher);
});

const all = async () => SignalsResponse.parse(await (await signals(req("/api/mcp/signals?days=400"))).json());

describe("enrichment in /api/mcp/signals", () => {
  it("is an object on an enriched signal and validates against the strict schema", async () => {
    const { signals: list } = await all();
    const acme = list.find((s) => s.ticker === "ACMR")!;
    expect(acme.enrichment).not.toBeNull();
    const e = EnrichmentItem.parse(acme.enrichment);
    expect(e.status).toBe("ok");
    expect(e.price_source).toBe("mock");
    expect(e.eps_basis).toBe("diluted");
    expect(e.close).toMatch(/^\d+(\.\d+)?$/);
    expect(e.as_of).toMatch(/ ET$/);
    expect(e.null_reasons).toEqual({});
  });

  it("carries null reasons for what is missing (a real company has no sample prices)", async () => {
    const { signals: list } = await all();
    const cat = list.find((s) => s.ticker === "CAT")!;
    expect(cat.enrichment).toMatchObject({ status: "partial", close: null, pe_ttm: null, price_source: "mock" });
    expect(cat.enrichment!.null_reasons).toMatchObject({ close: "price_unavailable", pe_ttm: "price_unavailable" });
    expect(cat.enrichment!.eps_ttm).not.toBeNull();
  });

  it("is null when a signal has none", async () => {
    getDb(":memory:").prepare("DELETE FROM enrichment WHERE signal_id = (SELECT min(signal_id) FROM enrichment)").run();
    const { signals: list } = await all();
    expect(list.some((s) => s.enrichment === null)).toBe(true);
    expect(list.some((s) => s.enrichment !== null)).toBe(true);
  });

  it("holds only public market data: no holdings, names or amounts of the portfolio", async () => {
    const { signals: list } = await all();
    const keys = new Set(list.flatMap((s) => (s.enrichment ? Object.keys(s.enrichment) : [])));
    expect([...keys].sort()).toEqual(Object.keys(EnrichmentItem.shape).sort());
    for (const k of keys) expect(k).not.toMatch(/held|portfolio|exposure|position/i);
  });
});

describe("enrichment in /api/mcp/ticker/[symbol]", () => {
  it("is on each signal of the ticker response", async () => {
    const res = await ticker(req("/api/mcp/ticker/ACMR"), { params: Promise.resolve({ symbol: "ACMR" }) });
    const t = TickerResponse.parse(await res.json());
    expect(t.signals.length).toBeGreaterThan(0);
    expect(t.signals.every((s) => s.enrichment !== null && s.enrichment.status === "ok")).toBe(true);
  });
});
