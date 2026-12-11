import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadConfig } from "@/lib/config";
import { openDb } from "@/lib/db";
import { ensureTickerMap } from "@/lib/watchlist/ensure-ticker-map";
import { FakeSec, NOW_ISO } from "./fake-sec";

const fake = new FakeSec();
beforeAll(() => fake.start());
afterAll(() => fake.stop());
const NOW = new Date(NOW_ISO);
const count = (db: ReturnType<typeof openDb>) => db.prepare("SELECT count(*) FROM ticker_map").pluck().get();

describe("ensureTickerMap", () => {
  it("mock mode loads the sample fixture without any request", async () => {
    fake.requests = [];
    const db = openDb(":memory:");
    expect(await ensureTickerMap(db, loadConfig({ SEC_ARCHIVES_URL: fake.url }), NOW)).toBe(true);
    expect(count(db)).toBe(31);
    expect(db.prepare("SELECT cik FROM ticker_map WHERE ticker = 'ACMR'").pluck().get()).toBe("0009000001");
    expect(fake.requests).toHaveLength(0);
    expect(await ensureTickerMap(db, loadConfig({}), NOW)).toBe(false);
  });

  it("live mode makes one request with the User-Agent, only when empty or older than 7 days", async () => {
    fake.requests = [];
    const config = loadConfig({ DATA_MODE: "live", SEC_USER_AGENT: "T t@example.invalid", SEC_ARCHIVES_URL: fake.url });
    const db = openDb(":memory:");
    expect(await ensureTickerMap(db, config, NOW)).toBe(true);
    expect(count(db)).toBe(3);
    expect(fake.requests).toEqual([
      { path: "/files/company_tickers.json", userAgent: "T t@example.invalid" },
      { path: "/files/company_tickers_exchange.json", userAgent: "T t@example.invalid" },
    ]);
    expect(db.prepare("SELECT exchange FROM ticker_exchange WHERE ticker = 'ACMR'").pluck().get()).toBe("Nasdaq");

    expect(await ensureTickerMap(db, config, new Date("2026-11-30T15:00:00Z"))).toBe(false);
    expect(fake.requests).toHaveLength(2);

    expect(await ensureTickerMap(db, config, new Date("2026-12-04T15:00:01Z"))).toBe(true);
    expect(fake.requests).toHaveLength(4);
  });
});

describe("ensureTickerExchanges (upgraded live database)", () => {
  it("loads the exchanges once when the table is empty, with the same User-Agent, and never again", async () => {
    const { ensureTickerExchanges } = await import("@/lib/watchlist/ensure-ticker-map");
    (globalThis as { __signalprismExchangeTried?: boolean }).__signalprismExchangeTried = false;
    fake.requests = [];
    const config = loadConfig({ DATA_MODE: "live", SEC_USER_AGENT: "T t@example.invalid", SEC_ARCHIVES_URL: fake.url });
    const db = openDb(":memory:");
    expect(await ensureTickerExchanges(db, config)).toBe(3);
    expect(db.prepare("SELECT count(*) FROM ticker_exchange").pluck().get()).toBe(3);
    expect(fake.requests.map((r) => r.path)).toEqual(["/files/company_tickers_exchange.json"]);
    expect(fake.requests[0].userAgent).toBe("T t@example.invalid");
    expect(await ensureTickerExchanges(db, config)).toBe(0);
    expect(fake.requests).toHaveLength(1);
    (globalThis as { __signalprismExchangeTried?: boolean }).__signalprismExchangeTried = false;
  });

  it("does nothing in mock mode, and a failing fetch is swallowed", async () => {
    const { ensureTickerExchanges } = await import("@/lib/watchlist/ensure-ticker-map");
    (globalThis as { __signalprismExchangeTried?: boolean }).__signalprismExchangeTried = false;
    fake.requests = [];
    expect(await ensureTickerExchanges(openDb(":memory:"), loadConfig({ SEC_ARCHIVES_URL: fake.url }))).toBe(0);
    expect(fake.requests).toHaveLength(0);
    fake.rules = [{ match: "company_tickers_exchange", status: 500, times: 9 }];
    const live = loadConfig({ DATA_MODE: "live", SEC_USER_AGENT: "T t@example.invalid", SEC_ARCHIVES_URL: fake.url });
    await expect(ensureTickerExchanges(openDb(":memory:"), live)).resolves.toBe(0);
    fake.rules = [];
    (globalThis as { __signalprismExchangeTried?: boolean }).__signalprismExchangeTried = false;
  });
});
