import Database from "better-sqlite3";
import { beforeEach, describe, expect, it } from "vitest";
import { migrate } from "@/lib/db";
import { ensureBars, getBars, lastExpectedBar, WINDOW_DAYS } from "@/lib/enrich/price-cache";
import { PriceProviderError, type PriceProvider, type RawBar } from "@/lib/enrich/price-provider";
import { isBusinessDay } from "@/lib/sec/lag";
import { addDays } from "@/lib/signals/dates";

/** A provider over an in-memory series that records every request. */
class FakeProvider implements PriceProvider {
  name = "fake";
  calls: { ticker: string; from: string; to: string }[] = [];
  fail: PriceProviderError | null = null;
  bars: RawBar[];

  constructor(bars: RawBar[]) {
    this.bars = bars;
  }

  async dailyCloses(ticker: string, from: string, to: string): Promise<RawBar[]> {
    this.calls.push({ ticker, from, to });
    if (this.fail) throw this.fail;
    return this.bars.filter((b) => b.date >= from && b.date <= to);
  }
}

/** Business-day closes ending on `end`, price rising by 1 a day, no splits. */
function series(end: string, n: number): RawBar[] {
  const out: RawBar[] = [];
  for (let d = end; out.length < n; d = addDays(d, -1)) if (isBusinessDay(d)) out.unshift({ date: d, close: "0", splitFactor: "1" });
  return out.map((b, i) => ({ ...b, close: String(100 + i) }));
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

  it("a data correction (the overlap bar's raw close changed) replaces the whole window with a second request", async () => {
    const p = new FakeProvider(series("2026-12-02", 300));
    await ensureBars(db, p, "ACMR", TODAY);
    const before = getBars(db, "ACMR");
    // The provider corrected its history: every raw close, old and new, is now halved.
    p.bars = series("2026-12-03", 301).map((b) => ({ ...b, close: (Number(b.close) / 2).toFixed(2) }));
    const r = await ensureBars(db, p, "ACMR", "2026-12-04");
    expect(r).toMatchObject({ calls: 2, refetched: true });
    expect(p.calls[1].from).toBe("2026-12-02"); // the incremental request that exposed the correction
    expect(p.calls[2].from).toBe(addDays("2026-12-04", -WINDOW_DAYS));
    const after = getBars(db, "ACMR");
    const old = before[10];
    expect(Number(after.find((b) => b.date === old.date)?.closeAdj)).toBe(Number(old.closeAdj) / 2);
    expect(after[after.length - 1].date).toBe("2026-12-03");
  });

  it("an unchanged overlap bar is not a split, even when the provider's decimals differ past 4 places", async () => {
    const p = new FakeProvider(series("2026-12-02", 300));
    await ensureBars(db, p, "ACMR", TODAY);
    p.bars = series("2026-12-03", 301).map((b) => ({ ...b, close: `${b.close}.00001` }));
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
    for (const close of ["abc", "-5", "0"]) {
      const p = new FakeProvider([...series("2026-12-01", 5), { date: "2026-12-02", close, splitFactor: "1" }]);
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
    db.prepare("INSERT INTO price_bar VALUES ('ACMR', ?, '1', '1', 'old')").run(addDays(TODAY, -WINDOW_DAYS - 1));
    db.prepare("INSERT INTO price_bar VALUES ('ACMR', ?, '1', '1', 'old')").run(addDays(TODAY, -WINDOW_DAYS));
    await ensureBars(db, p, "ACMR", TODAY);
    const dates = getBars(db, "ACMR").map((b) => b.date);
    expect(dates).not.toContain(addDays(TODAY, -WINDOW_DAYS - 1));
    expect(dates.every((d) => d >= addDays(TODAY, -WINDOW_DAYS))).toBe(true);
    // And on a cache hit too.
    db.prepare("INSERT INTO price_bar VALUES ('ACMR', '2020-01-02', '1', '1', 'old')").run();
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

describe("split adjustment (computed locally, ex-date bar unchanged)", () => {
  const fill = async (bars: RawBar[]) => {
    await ensureBars(db, new FakeProvider(bars), "ACMR", TODAY);
    return getBars(db, "ACMR");
  };
  const at = (bars: { date: string; closeAdj: string }[], d: string) => Number(bars.find((b) => b.date === d)!.closeAdj);

  it("a forward split: the ex-date bar is unchanged and the day before is divided by the factor", async () => {
    // 2-for-1 on 2026-11-18: the raw close falls from about 200 to about 100 that day.
    const bars = series("2026-12-02", 300).map((b) => ({ ...b, close: b.date < "2026-11-18" ? "200" : "100", splitFactor: b.date === "2026-11-18" ? "2" : "1" }));
    const got = await fill(bars);
    expect(at(got, "2026-11-18")).toBe(100);
    expect(at(got, "2026-11-17")).toBe(100); // 200 / 2
    expect(at(got, "2026-11-19")).toBe(100);
    expect(at(got, got[0].date)).toBe(100);
  });

  it("a reverse split (factor below 1) multiplies the earlier closes", async () => {
    // 1-for-10 on 2026-11-18: raw close goes from 10 to 100.
    const bars = series("2026-12-02", 300).map((b) => ({ ...b, close: b.date < "2026-11-18" ? "10" : "100", splitFactor: b.date === "2026-11-18" ? "0.1" : "1" }));
    const got = await fill(bars);
    expect(at(got, "2026-11-17")).toBe(100); // 10 / 0.1
    expect(at(got, "2026-11-18")).toBe(100);
  });

  it("two splits in the window multiply: bars before both are divided by both factors", async () => {
    // 3-for-1 on 2026-10-15, then 2-for-1 on 2026-11-18; raw closes 600 / 200 / 100.
    const bars = series("2026-12-02", 300).map((b) => ({
      ...b,
      close: b.date < "2026-10-15" ? "600" : b.date < "2026-11-18" ? "200" : "100",
      splitFactor: b.date === "2026-10-15" ? "3" : b.date === "2026-11-18" ? "2" : "1",
    }));
    const got = await fill(bars);
    expect(at(got, "2026-10-14")).toBe(100); // 600 / (3 * 2)
    expect(at(got, "2026-10-15")).toBe(100); // 200 / 2
    expect(at(got, "2026-11-17")).toBe(100);
    expect(at(got, "2026-11-18")).toBe(100);
  });

  it("a new split arriving in an incremental fetch recomputes locally with no extra request", async () => {
    const p = new FakeProvider(series("2026-12-02", 300));
    await ensureBars(db, p, "ACMR", TODAY);
    expect(at(getBars(db, "ACMR"), "2026-12-02")).toBe(399);
    // 2-for-1 on 2026-12-03: the new bar's raw close is half, its factor 2; older raw closes are unchanged.
    p.bars = [...series("2026-12-02", 300), { date: "2026-12-03", close: "199.5", splitFactor: "2" }];
    const r = await ensureBars(db, p, "ACMR", "2026-12-04");
    expect(r).toMatchObject({ calls: 1, refetched: false, added: 1 });
    expect(p.calls).toHaveLength(2); // the first fetch and one incremental: no refetch
    const got = getBars(db, "ACMR");
    expect(at(got, "2026-12-03")).toBe(199.5);
    expect(at(got, "2026-12-02")).toBe(199.5); // 399 / 2
    const first = series("2026-12-02", 300).find((b) => b.date === got[0].date)!;
    expect(at(got, got[0].date)).toBe(Number(first.close) / 2); // an old bar is halved too: its factor is applied locally
  });

  it("an invalid or non-positive split factor rejects the response", async () => {
    for (const splitFactor of ["0", "-2", "x"]) {
      const p = new FakeProvider([...series("2026-12-01", 5), { date: "2026-12-02", close: "5", splitFactor }]);
      await expect(ensureBars(db, p, "ACMR", TODAY)).rejects.toMatchObject({ kind: "bad_response" });
    }
  });
});
