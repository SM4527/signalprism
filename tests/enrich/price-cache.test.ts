import Database from "better-sqlite3";
import { beforeEach, describe, expect, it } from "vitest";
import { migrate } from "@/lib/db";
import { ensureBars, getBars, lastExpectedBar, WINDOW_DAYS } from "@/lib/enrich/price-cache";
import { PriceProviderError, type PriceBar, type PriceProvider } from "@/lib/enrich/price-provider";
import { isBusinessDay } from "@/lib/sec/lag";
import { addDays } from "@/lib/signals/dates";

/** A provider over an in-memory series that records every request. */
class FakeProvider implements PriceProvider {
  name = "fake";
  calls: { ticker: string; from: string; to: string }[] = [];
  fail: PriceProviderError | null = null;
  bars: PriceBar[];

  constructor(bars: PriceBar[]) {
    this.bars = bars;
  }

  async dailyCloses(ticker: string, from: string, to: string): Promise<PriceBar[]> {
    this.calls.push({ ticker, from, to });
    if (this.fail) throw this.fail;
    return this.bars.filter((b) => b.date >= from && b.date <= to);
  }
}

/** Business-day closes ending on `end`, price rising by 1 a day. */
function series(end: string, n: number): PriceBar[] {
  const out: PriceBar[] = [];
  for (let d = end; out.length < n; d = addDays(d, -1)) if (isBusinessDay(d)) out.unshift({ date: d, closeAdj: "0" });
  return out.map((b, i) => ({ ...b, closeAdj: String(100 + i) }));
}

let db: Database.Database;
beforeEach(() => {
  db = new Database(":memory:");
  migrate(db);
});

const TODAY = "2026-12-03"; // a Thursday

describe("lastExpectedBar", () => {
  it("is the previous trading day, skipping weekends and holidays", () => {
    expect(lastExpectedBar("2026-12-03")).toBe("2026-12-02");
    expect(lastExpectedBar("2026-12-07")).toBe("2026-12-04"); // Monday: Friday
    expect(lastExpectedBar("2026-12-26")).toBe("2026-12-24"); // 12-25 is a holiday
  });
});

describe("ensureBars", () => {
  it("first call fetches about a year in one request", async () => {
    const p = new FakeProvider(series("2026-12-02", 300));
    const r = await ensureBars(db, p, "ACMR", TODAY);
    expect(p.calls).toEqual([{ ticker: "ACMR", from: addDays(TODAY, -WINDOW_DAYS), to: TODAY }]);
    expect(r).toMatchObject({ calls: 1, refetched: false, lastBar: "2026-12-02" });
    const bars = getBars(db, "ACMR");
    expect(bars.length).toBe(r.added);
    expect(bars.length).toBeGreaterThan(252);
    expect(bars.map((b) => b.date)).toEqual([...bars.map((b) => b.date)].sort());
  });

  it("a second call the same day makes zero provider calls", async () => {
    const p = new FakeProvider(series("2026-12-02", 300));
    await ensureBars(db, p, "ACMR", TODAY);
    const r = await ensureBars(db, p, "ACMR", TODAY);
    expect(r.calls).toBe(0);
    expect(p.calls).toHaveLength(1);
  });

  it("the next trading day fetches only what is missing, starting at the last cached date", async () => {
    const p = new FakeProvider(series("2026-12-02", 300));
    await ensureBars(db, p, "ACMR", TODAY);
    p.bars = series("2026-12-03", 301);
    const r = await ensureBars(db, p, "ACMR", "2026-12-04");
    expect(p.calls[1]).toEqual({ ticker: "ACMR", from: "2026-12-02", to: "2026-12-04" });
    expect(r).toMatchObject({ calls: 1, added: 1, refetched: false, lastBar: "2026-12-03" });
  });

  it("makes no call over a weekend or a holiday when the cache reaches the last trading day", async () => {
    const p = new FakeProvider(series("2026-12-24", 300));
    await ensureBars(db, p, "ACMR", "2026-12-28"); // Monday after the 24th: fetch once
    expect(p.calls).toHaveLength(1);
    expect((await ensureBars(db, p, "ACMR", "2026-12-26")).calls).toBe(0); // Saturday after the 12-25 holiday
    expect(p.calls).toHaveLength(1);
  });

  it("does not ask again the same day when the provider had nothing newer (price_fetch)", async () => {
    const p = new FakeProvider(series("2026-12-01", 300)); // provider lags a day
    await ensureBars(db, p, "ACMR", TODAY);
    const again = await ensureBars(db, p, "ACMR", TODAY);
    expect(again.calls).toBe(0);
    expect(p.calls).toHaveLength(1);
    expect((await ensureBars(db, p, "ACMR", "2026-12-04")).calls).toBe(1); // next day it may ask again
  });

  it("a changed overlap bar (split) replaces the whole window with a second request", async () => {
    const p = new FakeProvider(series("2026-12-02", 300));
    await ensureBars(db, p, "ACMR", TODAY);
    const before = getBars(db, "ACMR");
    // A 2-for-1 split: every adjusted close, old and new, is halved.
    p.bars = series("2026-12-03", 301).map((b) => ({ ...b, closeAdj: (Number(b.closeAdj) / 2).toFixed(2) }));
    const r = await ensureBars(db, p, "ACMR", "2026-12-04");
    expect(r).toMatchObject({ calls: 2, refetched: true });
    expect(p.calls[1].from).toBe("2026-12-02"); // the incremental request that exposed the split
    expect(p.calls[2].from).toBe(addDays("2026-12-04", -WINDOW_DAYS));
    const after = getBars(db, "ACMR");
    const old = before[10];
    expect(after.find((b) => b.date === old.date)?.closeAdj).toBe((Number(old.closeAdj) / 2).toFixed(2));
    expect(after[after.length - 1].date).toBe("2026-12-03");
  });

  it("an unchanged overlap bar is not a split, even when the provider's decimals differ past 4 places", async () => {
    const p = new FakeProvider(series("2026-12-02", 300));
    await ensureBars(db, p, "ACMR", TODAY);
    p.bars = series("2026-12-03", 301).map((b) => ({ ...b, closeAdj: `${b.closeAdj}.00001` }));
    expect((await ensureBars(db, p, "ACMR", "2026-12-04")).refetched).toBe(false);
  });

  it("a provider error leaves the cache untouched and does not count as fetched", async () => {
    const p = new FakeProvider(series("2026-12-02", 300));
    await ensureBars(db, p, "ACMR", TODAY);
    const before = getBars(db, "ACMR");
    p.fail = new PriceProviderError("rate_limited", "429");
    await expect(ensureBars(db, p, "ACMR", "2026-12-04")).rejects.toMatchObject({ kind: "rate_limited" });
    expect(getBars(db, "ACMR")).toEqual(before);
    p.fail = null;
    p.bars = series("2026-12-03", 301);
    expect((await ensureBars(db, p, "ACMR", "2026-12-04")).calls).toBe(1); // may retry the same day
  });

  it("a provider error on the first call leaves nothing behind", async () => {
    const p = new FakeProvider([]);
    p.fail = new PriceProviderError("unavailable", "down");
    await expect(ensureBars(db, p, "ACMR", TODAY)).rejects.toBeInstanceOf(PriceProviderError);
    expect(getBars(db, "ACMR")).toEqual([]);
    expect(db.prepare("SELECT count(*) FROM price_fetch").pluck().get()).toBe(0);
  });

  it("an invalid bar rejects the whole response with bad_response and writes nothing", async () => {
    for (const closeAdj of ["abc", "-5", "0"]) {
      const p = new FakeProvider([...series("2026-12-01", 5), { date: "2026-12-02", closeAdj }]);
      await expect(ensureBars(db, p, "ACMR", TODAY)).rejects.toMatchObject({ kind: "bad_response" });
    }
    expect(getBars(db, "ACMR")).toEqual([]);
  });

  it("ignores bars dated after today", async () => {
    const p = new FakeProvider(series("2026-12-10", 300));
    await ensureBars(db, p, "ACMR", TODAY);
    expect(getBars(db, "ACMR", 1)[0].date <= TODAY).toBe(true);
  });

  it("prunes rows older than about 400 calendar days on every call", async () => {
    const p = new FakeProvider(series("2026-12-02", 300));
    db.prepare("INSERT INTO price_bar VALUES ('ACMR', ?, '1', 'old')").run(addDays(TODAY, -WINDOW_DAYS - 1));
    db.prepare("INSERT INTO price_bar VALUES ('ACMR', ?, '1', 'old')").run(addDays(TODAY, -WINDOW_DAYS));
    await ensureBars(db, p, "ACMR", TODAY);
    const dates = getBars(db, "ACMR").map((b) => b.date);
    expect(dates).not.toContain(addDays(TODAY, -WINDOW_DAYS - 1));
    expect(dates.every((d) => d >= addDays(TODAY, -WINDOW_DAYS))).toBe(true);
    // And on a cache hit too.
    db.prepare("INSERT INTO price_bar VALUES ('ACMR', '2020-01-02', '1', 'old')").run();
    expect((await ensureBars(db, p, "ACMR", TODAY)).calls).toBe(0);
    expect(getBars(db, "ACMR").map((b) => b.date)).not.toContain("2020-01-02");
  });

  it("keeps tickers apart and treats BRK.B and BRK-B as one", async () => {
    const p = new FakeProvider(series("2026-12-02", 300));
    await ensureBars(db, p, "BRK.B", TODAY);
    expect((await ensureBars(db, p, "BRK-B", TODAY)).calls).toBe(0);
    expect(getBars(db, "BRK-B").length).toBeGreaterThan(0);
    expect(getBars(db, "ACMR")).toEqual([]);
    expect(p.calls[0].ticker).toBe("BRK-B");
  });

  it("getBars returns the last `limit` bars, ascending", async () => {
    await ensureBars(db, new FakeProvider(series("2026-12-02", 300)), "ACMR", TODAY);
    const last5 = getBars(db, "ACMR", 5);
    expect(last5.map((b) => b.date)).toEqual([...last5.map((b) => b.date)].sort());
    expect(last5[4].date).toBe("2026-12-02");
    expect(last5).toHaveLength(5);
  });
});
