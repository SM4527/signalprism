import type Database from "better-sqlite3";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { openDb } from "@/lib/db";
import { countPriceCall, priceCallsInHour, uniqueTickersInMonth } from "@/lib/enrich/price-calls";
import { ensureBars, getBars } from "@/lib/enrich/price-cache";
import { TIINGO_DAILY_LIMIT, TIINGO_HOURLY_LIMIT, TiingoPriceProvider } from "@/lib/enrich/tiingo-price-provider";
import { buildEnricher } from "@/lib/enrich/providers";
import { loadConfig } from "@/lib/config";
import { RateLimiter } from "@/lib/sec/limiter";
import { FakeTiingo, row } from "./fake-tiingo";

const KEY = "tk-SECRET-0123456789";
const fake = new FakeTiingo();
beforeAll(() => fake.start());
afterAll(() => fake.stop());

let db: Database.Database;
let slept: number[];
let warned: string[];
let clock: Date;
beforeEach(() => {
  db = openDb(":memory:");
  fake.seen = [];
  fake.script = [];
  fake.rows = [];
  slept = [];
  warned = [];
  clock = new Date("2026-12-03T15:20:00Z");
});

const make = (over: Partial<ConstructorParameters<typeof TiingoPriceProvider>[0]> = {}) =>
  new TiingoPriceProvider({
    key: KEY,
    db,
    baseUrl: fake.url,
    limiter: new RateLimiter(1000),
    now: () => clock,
    sleep: async (ms) => void slept.push(ms),
    warn: (m) => warned.push(m),
    ...over,
  });
const get = (p: TiingoPriceProvider, t = "ACMR") => p.dailyCloses(t, "2026-11-01", "2026-12-02");

describe("a successful response", () => {
  it("returns raw closes and split factors, dates trimmed to YYYY-MM-DD, ascending", async () => {
    fake.rows = [row("2026-11-20", 12.5), row("2026-11-19", 12.25, 2, 0.1)];
    const bars = await get(make());
    expect(bars).toEqual([
      { date: "2026-11-19", close: "12.25", splitFactor: "2" },
      { date: "2026-11-20", close: "12.5", splitFactor: "1" },
    ]);
  });

  it("an empty answer is no bars", async () => {
    expect(await get(make())).toEqual([]);
  });

  it("asks for startDate, endDate and format=json, with the ticker mapped (BRK.B -> BRK-B)", async () => {
    await make().dailyCloses("BRK.B", "2026-11-01", "2026-12-02");
    expect(fake.seen[0].url).toBe("/tiingo/daily/BRK-B/prices?startDate=2026-11-01&endDate=2026-12-02&format=json");
  });
});

describe("the key", () => {
  it("travels only in the Authorization header, never in the URL", async () => {
    await get(make());
    expect(fake.seen[0].authorization).toBe(`Token ${KEY}`);
    expect(fake.seen.map((s) => s.url).join("\n")).not.toContain(KEY);
    expect(fake.seen.map((s) => s.url).join("\n")).not.toMatch(/token|key/i);
  });

  it("is not in any error, warning, stored row or the serialized provider", async () => {
    const errors: string[] = [];
    for (const a of [{ status: 404 }, { status: 500 }, { status: 200, body: "not json" }, { status: 200, body: { detail: "x" } }, { status: 429 }]) {
      fake.script = [a];
      try {
        await get(make());
      } catch (e) {
        errors.push(String((e as Error).message), JSON.stringify(e));
      }
    }
    const p = make();
    const stored = JSON.stringify(
      ["price_call_hourly", "price_cooldown", "price_ticker_month", "price_bar", "price_fetch"].map((t) => db.prepare(`SELECT * FROM ${t}`).all()),
    );
    for (const text of [...errors, ...warned, stored, JSON.stringify(p)]) expect(text).not.toContain(KEY);
  });

  it("a network failure carries no detail", async () => {
    const p = make({ baseUrl: "http://127.0.0.1:1" });
    const e = await get(p).catch((x) => x);
    expect(e).toMatchObject({ kind: "unavailable", message: "request failed" });
  });

  it("a missing key skips the price half: no provider is built, no request is made", async () => {
    const config = loadConfig({ DATA_MODE: "live", SEC_USER_AGENT: "x y@example.invalid", PRICE_PROVIDER: "tiingo" });
    const enricher = buildEnricher(db, config, null, "http://127.0.0.1:1")!;
    expect(enricher).not.toBeNull();
    expect(fake.seen).toHaveLength(0);
  });
});

describe("status codes", () => {
  it.each([
    [404, "not_found"],
    [500, "unavailable"],
    [503, "unavailable"],
    [401, "unavailable"],
  ] as const)("%i is %s", async (status, kind) => {
    fake.script = [{ status, body: { detail: "x" } }];
    await expect(get(make())).rejects.toMatchObject({ kind });
  });

  it("malformed JSON and a wrong shape are bad_response", async () => {
    fake.script = [{ status: 200, body: "{not json" }];
    await expect(get(make())).rejects.toMatchObject({ kind: "bad_response" });
    fake.script = [{ status: 200, body: { detail: "Error: nope" } }];
    await expect(get(make())).rejects.toMatchObject({ kind: "bad_response" });
    fake.script = [{ status: 200, body: [{ date: "2026-11-20T00:00:00.000Z", close: "x" }] }];
    await expect(get(make())).rejects.toMatchObject({ kind: "bad_response" });
  });

  it("a ticker with odd characters never reaches the network", async () => {
    await expect(make().dailyCloses("../x", "2026-11-01", "2026-12-02")).rejects.toMatchObject({ kind: "not_found" });
    expect(fake.seen).toHaveLength(0);
  });
});

describe("429", () => {
  it("retries once when Retry-After is 10 seconds or less, then succeeds; both requests are counted", async () => {
    fake.rows = [row("2026-11-20", 12.5)];
    fake.script = [{ status: 429, headers: { "retry-after": "3" } }];
    const bars = await get(make());
    expect(bars).toHaveLength(1);
    expect(slept).toEqual([3000]);
    expect(fake.seen).toHaveLength(2);
    expect(priceCallsInHour(db, "tiingo", clock)).toBe(2);
    expect(warned).toHaveLength(0);
  });

  it("fails at once with no retry when Retry-After is over 10 seconds, and pauses until the next UTC hour", async () => {
    fake.script = [{ status: 429, headers: { "retry-after": "30" } }];
    await expect(get(make())).rejects.toMatchObject({ kind: "rate_limited" });
    expect(slept).toEqual([]);
    expect(fake.seen).toHaveLength(1);
    expect(warned).toEqual(["Tiingo 429 despite guard: counts may be out of sync"]);
    expect(db.prepare("SELECT until_utc FROM price_cooldown WHERE provider = 'tiingo'").pluck().get()).toBe("2026-12-03T16:00:00.000Z");
  });

  it("a 429 with no Retry-After header is not retried", async () => {
    fake.script = [{ status: 429 }];
    await expect(get(make())).rejects.toMatchObject({ kind: "rate_limited" });
    expect(fake.seen).toHaveLength(1);
  });

  it("a second 429 gives up (at most one retry) and pauses", async () => {
    fake.script = [
      { status: 429, headers: { "retry-after": "1" } },
      { status: 429, headers: { "retry-after": "1" } },
    ];
    await expect(get(make())).rejects.toMatchObject({ kind: "rate_limited" });
    expect(fake.seen).toHaveLength(2);
    expect(warned).toHaveLength(1);
  });

  it("while paused no request is made, a new provider object (a restart) respects it, and it ends at the hour", async () => {
    fake.script = [{ status: 429 }];
    await get(make()).catch(() => {});
    fake.seen = [];
    clock = new Date("2026-12-03T15:59:59Z");
    await expect(get(make())).rejects.toMatchObject({ kind: "rate_limited" }); // a fresh instance, same database
    expect(fake.seen).toHaveLength(0);
    clock = new Date("2026-12-03T16:00:01Z");
    await get(make());
    expect(fake.seen).toHaveLength(1);
  });
});

describe("the free-tier guard", () => {
  it("stops at 50 requests in a UTC hour, before sending", async () => {
    const p = make();
    for (let i = 0; i < TIINGO_HOURLY_LIMIT; i++) await get(p, `T${i}`);
    expect(fake.seen).toHaveLength(TIINGO_HOURLY_LIMIT);
    await expect(get(p, "ONEMORE")).rejects.toMatchObject({ kind: "rate_limited" });
    expect(fake.seen).toHaveLength(TIINGO_HOURLY_LIMIT);
    clock = new Date("2026-12-03T16:05:00Z"); // the next hour
    await get(p, "ONEMORE");
    expect(fake.seen).toHaveLength(TIINGO_HOURLY_LIMIT + 1);
  });

  it("stops at 1,000 requests in an Eastern day", async () => {
    // The Eastern day of 2026-12-03 runs 05:00Z to 05:00Z: 19 hours of 50 on the 3rd plus one on the 4th make 1,000.
    const hours = [...Array.from({ length: 19 }, (_, i) => `2026-12-03T${String(5 + i).padStart(2, "0")}`), "2026-12-04T00"];
    for (const h of hours) for (let i = 0; i < 50; i++) countPriceCall(db, "tiingo", new Date(`${h}:10:00Z`));
    clock = new Date("2026-12-04T01:00:00Z"); // 20:00 ET on the 3rd, a fresh hour
    expect(TIINGO_DAILY_LIMIT).toBe(1000);
    await expect(get(make())).rejects.toMatchObject({ kind: "rate_limited", message: "daily request limit reached" });
    expect(fake.seen).toHaveLength(0);
  });

  it("ensureBars asks the guard before it counts or sends, so a refused call costs nothing", async () => {
    const p = make();
    for (let i = 0; i < TIINGO_HOURLY_LIMIT; i++) countPriceCall(db, "tiingo", clock);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(clock);
    try {
      await expect(ensureBars(db, p, "ACMR", "2026-12-03")).rejects.toMatchObject({ kind: "rate_limited" });
    } finally {
      vi.useRealTimers();
    }
    expect(fake.seen).toHaveLength(0);
    expect(priceCallsInHour(db, "tiingo", clock)).toBe(TIINGO_HOURLY_LIMIT);
    expect(db.prepare("SELECT count(*) FROM price_fetch").pluck().get()).toBe(0);
  });

  it("counts unique tickers per month (display only; no guard)", async () => {
    const p = make();
    await get(p, "AAA");
    await get(p, "AAA");
    await get(p, "BBB");
    expect(uniqueTickersInMonth(db, "tiingo", clock)).toBe(2);
    expect(uniqueTickersInMonth(db, "tiingo", new Date("2027-01-02T00:00:00Z"))).toBe(0);
  });

  it("the limiter keeps one request per second", async () => {
    const t = { now: 0 };
    const waits: number[] = [];
    const limiter = new RateLimiter(1, () => t.now, async (ms) => void ((t.now += ms), waits.push(ms)));
    const p = make({ limiter });
    await get(p, "AAA");
    await get(p, "BBB");
    expect(waits).toEqual([1000]);
  });
});

describe("with the cache", () => {
  const history = (n: number, splits: Record<string, number> = {}) => {
    const rows = [];
    for (let i = 0; i < n; i++) {
      const d = new Date(Date.UTC(2026, 0, 2) + i * 86_400_000);
      if (d.getUTCDay() === 0 || d.getUTCDay() === 6) continue;
      const date = d.toISOString().slice(0, 10);
      rows.push(row(date, 100 + i, splits[date] ?? 1));
    }
    return rows;
  };

  it("a split arriving in an incremental fetch is applied locally: one request, no refetch, earlier closes divided", async () => {
    const p = make();
    fake.rows = history(333); // through Monday 2026-11-30
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(clock);
    try {
      await ensureBars(db, p, "ACMR", "2026-12-01");
      const last = getBars(db, "ACMR", 1)[0];
      expect(fake.seen).toHaveLength(1);
      // Next day: the overlap bar is unchanged (raw), and a 2-for-1 split lands on the new bar.
      const all = history(334); // adds Tuesday 2026-12-01
      fake.rows = [...all.slice(0, -1), { ...all[all.length - 1], splitFactor: 2 }];
      await ensureBars(db, p, "ACMR", "2026-12-02");
      expect(fake.seen).toHaveLength(2); // exactly one more request
      const bars = getBars(db, "ACMR");
      const prev = bars.find((b) => b.date === last.date)!;
      expect(Number(prev.closeAdj)).toBe(Number(last.closeAdj) / 2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a data correction (the overlap bar's raw close differs) triggers a full refetch", async () => {
    const p = make();
    fake.rows = history(333);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(clock);
    try {
      await ensureBars(db, p, "ACMR", "2026-12-01");
      fake.seen = [];
      fake.rows = history(334).map((r) => ({ ...r, close: r.close + 1 })); // every close corrected
      const r = await ensureBars(db, p, "ACMR", "2026-12-02");
      expect(r).toMatchObject({ calls: 2, refetched: true });
      expect(fake.seen).toHaveLength(2);
      expect(fake.seen[1].url).toContain("startDate=2025-"); // the full window
    } finally {
      vi.useRealTimers();
    }
  });
});
