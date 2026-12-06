import type Database from "better-sqlite3";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { TiingoPriceProvider } from "@/lib/enrich/tiingo-price-provider";
import { fillReturns } from "@/lib/returns/fill";
import { RateLimiter } from "@/lib/sec/limiter";
import { FakeTiingo, row } from "../enrich/fake-tiingo";
import { addSignal, dump, makeDb, series } from "./helpers";

const tiingo = new FakeTiingo();
beforeAll(() => tiingo.start());
afterAll(() => tiingo.stop());

const NOW = new Date("2026-12-04T16:00:00Z");
const rows = series("2026-08-03", "2026-12-03").map((b) => row(b.date, Number(b.close)));
const KEY = "tk-SECRET-0123456789";

let db: Database.Database;
let provider: TiingoPriceProvider;
beforeEach(() => {
  db = makeDb();
  tiingo.seen = [];
  tiingo.script = [];
  tiingo.rows = rows;
  provider = new TiingoPriceProvider({ key: KEY, db, baseUrl: tiingo.url, limiter: new RateLimiter(1000), now: () => NOW, sleep: async () => undefined, warn: () => undefined });
  addSignal(db, { id: 1, filedAt: "2026-08-14" });
});
const run = () => fillReturns(db, provider, { now: NOW, horizons: [30, 90], benchmark: "SPY", budgetMs: 60_000, maxNewTickers: null });

describe("against the fake Tiingo server", () => {
  it("200 for both: ok rows, one request each", async () => {
    const r = await run();
    expect(r).toMatchObject({ stopped: "done", calls: 2, ok: 2 });
    expect(tiingo.seen.map((s) => s.url.split("/")[3])).toEqual(["SPY", "ACMR"]);
    expect(tiingo.seen.every((s) => s.authorization === `Token ${KEY}`)).toBe(true);
  });

  it("404 for the stock writes not_found and nothing else", async () => {
    tiingo.script = [{ status: 200, body: rows }, { status: 404, body: { detail: "Not found." } }];
    await run();
    expect(dump(db).map((d) => [d.status, d.reason, d.error])).toEqual([["unavailable", "not_found", null], ["unavailable", "not_found", null]]);
  });

  it("5xx for the stock is stored as a class, never as a message or body", async () => {
    tiingo.script = [{ status: 200, body: rows }, { status: 503, body: "upstream exploded " + KEY }];
    await run();
    expect(dump(db).map((d) => [d.status, d.error])).toEqual([["pending", "unavailable"], ["pending", "unavailable"]]);
    expect(JSON.stringify(db.prepare("SELECT * FROM signal_return").all())).not.toContain("exploded");
  });

  it("a 429 stops the run, sets the cooldown, and the next run makes no request", async () => {
    tiingo.script = [{ status: 200, body: rows }, { status: 429, headers: { "retry-after": "600" } }];
    const first = await run();
    expect(first.stopped).toBe("guard");
    expect(dump(db).map((d) => [d.status, d.error])).toEqual([["pending", "rate_limited"], ["pending", "rate_limited"]]);
    const seen = tiingo.seen.length;
    const second = await run();
    expect(second.stopped).toBe("guard");
    expect(tiingo.seen.length).toBe(seen); // the cooldown is respected
  });

  it("the hourly guard stops before any request", async () => {
    db.prepare("INSERT INTO price_call_hourly (hour_utc, provider, calls) VALUES (?, 'tiingo', 50)").run(NOW.toISOString().slice(0, 13));
    const r = await run();
    expect(r.stopped).toBe("guard");
    expect(tiingo.seen).toHaveLength(0);
    expect(dump(db).every((d) => d.status === "pending")).toBe(true);
  });
});
