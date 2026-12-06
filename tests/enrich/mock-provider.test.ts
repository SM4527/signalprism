import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { migrate } from "@/lib/db";
import { MockPriceProvider } from "@/lib/enrich/mock-price-provider";
import { ensureBars, getBars } from "@/lib/enrich/price-cache";
import { computeTrend } from "@/lib/enrich/trend";

const PRICES = join(process.cwd(), "tests", "fixtures", "prices");

describe("MockPriceProvider", () => {
  const mock = new MockPriceProvider();

  it("returns the range inclusive, ascending", async () => {
    const all = await mock.dailyCloses("ACMR", "2000-01-01", "2100-01-01");
    expect(all).toHaveLength(300);
    const part = await mock.dailyCloses("ACMR", all[10].date, all[20].date);
    expect(part).toHaveLength(11);
    expect(part[0].date).toBe(all[10].date);
    expect(part[10].date).toBe(all[20].date);
  });

  it("is keyed by ticker, normalized: acmr = ACMR", async () => {
    expect((await mock.dailyCloses("acmr", "2000-01-01", "2100-01-01")).length).toBe(300);
  });

  it("matches BRK.B to a BRK-B file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "prices-"));
    writeFileSync(join(dir, "x.json"), JSON.stringify({ ticker: "BRK-B", bars: [{ date: "2026-01-02", close: "10.00" }] }));
    expect(await new MockPriceProvider({ dir }).dailyCloses("BRK.B", "2026-01-01", "2026-01-31")).toHaveLength(1);
  });

  it("an unknown ticker is not_found", async () => {
    await expect(mock.dailyCloses("ZZZZ", "2026-01-01", "2026-02-01")).rejects.toMatchObject({ kind: "not_found" });
  });

  it("a malformed fixture file fails loudly at load", () => {
    const dir = mkdtempSync(join(tmpdir(), "prices-"));
    writeFileSync(join(dir, "bad.json"), JSON.stringify({ ticker: "X", bars: [{ date: "nope", close: "1" }] }));
    expect(() => new MockPriceProvider({ dir })).toThrow();
  });

  it("`today` shifts every series by whole weeks so the last bar is in the last week before it", async () => {
    const plain = await mock.dailyCloses("ACMR", "2000-01-01", "2100-01-01");
    const shifted = await new MockPriceProvider({ today: "2027-03-10" }).dailyCloses("ACMR", "2000-01-01", "2100-01-01");
    const shift = (Date.parse(shifted[0].date) - Date.parse(plain[0].date)) / 86_400_000;
    expect(shift % 7).toBe(0);
    expect(shifted[299].date < "2027-03-10").toBe(true);
    expect(Date.parse("2027-03-10") - Date.parse(shifted[299].date)).toBeLessThanOrEqual(7 * 86_400_000);
    expect(shifted.map((b) => b.close)).toEqual(plain.map((b) => b.close));
  });

  it("works with the cache end to end: one request, then none", async () => {
    const db = new Database(":memory:");
    migrate(db);
    const r = await ensureBars(db, mock, "JNPR", "2026-12-03");
    expect(r.calls).toBe(1);
    expect(getBars(db, "JNPR").length).toBeGreaterThan(252);
    expect(computeTrend(getBars(db, "JNPR")).dma200.value).not.toBeNull();
    expect((await ensureBars(db, mock, "JNPR", "2026-12-03")).calls).toBe(0);
  });
});

describe("price fixtures", () => {
  it("cover the sample watch list's made-up tickers only", () => {
    const sample = JSON.parse(readFileSync(join(process.cwd(), "tests", "fixtures", "sample", "company_tickers.json"), "utf8"));
    const known = new Set(Object.values<{ ticker: string }>(sample).map((c) => c.ticker));
    // SPY.json is the synthetic benchmark series for returns after filing, not a watch-list company.
    const files = readdirSync(PRICES).filter((f) => f.endsWith(".json") && !f.startsWith("synthetic_") && f !== "SPY.json");
    expect(files.length).toBe(10);
    for (const f of files) expect(known.has(f.replace(".json", "")), f).toBe(true);
  });

  it("SPY.json, the returns benchmark, is a valid series on the same trading days as the sample tickers", () => {
    const spy = JSON.parse(readFileSync(join(PRICES, "SPY.json"), "utf8"));
    const acmr = JSON.parse(readFileSync(join(PRICES, "ACMR.json"), "utf8"));
    expect(spy.ticker).toBe("SPY");
    expect(spy.bars.map((b: { date: string }) => b.date)).toEqual(acmr.bars.map((b: { date: string }) => b.date));
  });

  it("every file parses with ascending, unique dates and positive closes", () => {
    for (const f of readdirSync(PRICES).filter((f) => f.endsWith(".json"))) {
      const { bars } = JSON.parse(readFileSync(join(PRICES, f), "utf8"));
      const dates = bars.map((b: { date: string }) => b.date);
      expect(dates, f).toEqual([...new Set(dates)].sort());
      for (const b of bars) {
        expect(Number(b.close), f).toBeGreaterThan(0);
        expect(Number(b.splitFactor ?? "1"), f).toBeGreaterThan(0);
      }
    }
  });
});
