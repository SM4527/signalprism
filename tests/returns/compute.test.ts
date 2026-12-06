import { describe, expect, it } from "vitest";
import { getBars } from "@/lib/enrich/price-cache";
import type { PriceBar } from "@/lib/enrich/price-provider";
import { computeReturns, horizonsToCompute, type StoredHorizon } from "@/lib/returns/compute";
import { isBusinessDay } from "@/lib/sec/lag";
import { addDays } from "@/lib/signals/dates";
import Database from "better-sqlite3";
import { migrate } from "@/lib/db";

/** Business-day bars from `from` to `to`; `close(date)` gives each close. */
function bars(from: string, to: string, close: (d: string) => string = () => "100"): PriceBar[] {
  const out: PriceBar[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) if (isBusinessDay(d)) out.push({ date: d, closeAdj: close(d) });
  return out;
}
const without = (b: PriceBar[], ...dates: string[]) => b.filter((x) => !dates.includes(x.date));
const only30 = (r: ReturnType<typeof computeReturns>) => r[0];

// Friday 2026-08-14 filing -> base Monday 2026-08-17 -> 30d target Wednesday 2026-09-16 (Labor Day was 09-07).
const FILED = "2026-08-14";
const TODAY = "2026-12-04";
const priced = (d: string) => (d === "2026-08-17" ? "100" : d === "2026-09-16" ? "110" : d === "2026-11-16" ? "90" : "100");

describe("base date", () => {
  it("is the next trading day: Friday filing -> Monday", () => {
    const r = only30(computeReturns(bars("2026-08-03", "2026-12-03", priced), bars("2026-08-03", "2026-12-03"), FILED, [30], TODAY));
    expect(r.baseDate).toBe("2026-08-17");
  });

  it("skips a holiday: filing the day before Labor Day -> Tuesday", () => {
    const b = bars("2026-08-20", "2026-12-03");
    expect(only30(computeReturns(b, b, "2026-09-04", [30], TODAY)).baseDate).toBe("2026-09-08");
  });

  it("is after the filing day even when the filing day has a bar (never the filing-day close)", () => {
    const b = bars("2026-08-03", "2026-12-03");
    expect(only30(computeReturns(b, b, "2026-08-12", [30], TODAY)).baseDate).toBe("2026-08-13");
  });

  it("is pending with nothing set when the benchmark has no bar after the filing yet", () => {
    const b = bars("2026-08-03", "2026-08-14");
    expect(computeReturns(b, b, FILED, [30, 90], "2026-08-15")).toMatchObject([{ status: "pending", baseDate: null }, { status: "pending", baseDate: null }]);
  });
});

describe("horizon and return", () => {
  const stock = bars("2026-08-03", "2026-12-03", priced);
  const spy = bars("2026-08-03", "2026-12-03", (d) => (d === "2026-09-16" ? "101.903" : "100"));

  it("computes return, benchmark return and excess to 4 decimals", () => {
    expect(only30(computeReturns(stock, spy, FILED, [30], TODAY))).toMatchObject({
      status: "ok", reason: null, baseDate: "2026-08-17", targetDate: "2026-09-16", priceDate: "2026-09-16",
      baseClose: "100", close: "110", benchBaseClose: "100", benchClose: "101.903",
      retPct: "10.0000", benchRetPct: "1.9030", excessPp: "8.0970",
    });
  });

  it("uses the last trading day on or before a weekend target", () => {
    // Base Mon 2026-08-17 + 90 = Sunday 2026-11-15 -> Friday 2026-11-13.
    const s = bars("2026-08-03", "2026-12-03", (d) => (d === "2026-11-13" ? "80" : "100"));
    const [r30, r90] = computeReturns(s, bars("2026-08-03", "2026-12-03"), FILED, [30, 90], TODAY);
    expect(r30.status).toBe("ok");
    expect(r90).toMatchObject({ status: "ok", targetDate: "2026-11-15", priceDate: "2026-11-13", retPct: "-20.0000", benchRetPct: "0.0000", excessPp: "-20.0000" });
  });

  it("uses the previous trading day when the target is a holiday", () => {
    // Base Fri 2026-08-07 + 31 days = Labor Day, Mon 2026-09-07 -> the Friday before.
    const b = bars("2026-07-20", "2026-12-03", (d) => (d === "2026-09-04" ? "105" : "100"));
    const r = only30(computeReturns(b, bars("2026-07-20", "2026-12-03"), "2026-08-06", [31], TODAY));
    expect(r).toMatchObject({ baseDate: "2026-08-07", targetDate: "2026-09-07", priceDate: "2026-09-04", retPct: "5.0000", status: "ok" });
  });

  it("is mature exactly on the target day and pending one day short", () => {
    const at = (end: string) => only30(computeReturns(bars("2026-08-03", end, priced), bars("2026-08-03", end), FILED, [30], TODAY));
    expect(at("2026-09-16").status).toBe("ok");
    expect(at("2026-09-15")).toMatchObject({ status: "pending", priceDate: null, retPct: null, targetDate: "2026-09-16", baseClose: "100" });
  });

  it("is pending while only the benchmark or only the stock is short of the target", () => {
    const full = bars("2026-08-03", "2026-12-03", priced);
    const short = bars("2026-08-03", "2026-09-15", priced);
    expect(only30(computeReturns(full, short, FILED, [30], "2026-09-20")).status).toBe("pending");
    expect(only30(computeReturns(short, full, FILED, [30], "2026-09-20")).status).toBe("pending");
  });

  it("keeps a mature 30-day result while the 90-day is pending", () => {
    const b = bars("2026-08-03", "2026-10-01", priced);
    expect(computeReturns(b, b, FILED, [30, 90], "2026-10-02").map((r) => r.status)).toEqual(["ok", "pending"]);
  });

  it("handles zero and negative returns", () => {
    const flat = bars("2026-08-03", "2026-12-03");
    expect(only30(computeReturns(flat, flat, FILED, [30], TODAY))).toMatchObject({ retPct: "0.0000", excessPp: "0.0000" });
    const down = bars("2026-08-03", "2026-12-03", (d) => (d >= "2026-09-16" ? "66.6666" : "100"));
    expect(only30(computeReturns(down, flat, FILED, [30], TODAY)).retPct).toBe("-33.3334");
  });

  it("subtracts the rounded returns so the shown numbers add up", () => {
    const s = bars("2026-08-03", "2026-12-03", (d) => (d >= "2026-09-16" ? "100.00006" : "100"));
    const p = bars("2026-08-03", "2026-12-03", (d) => (d >= "2026-09-16" ? "100.00004" : "100"));
    expect(only30(computeReturns(s, p, FILED, [30], TODAY))).toMatchObject({ retPct: "0.0001", benchRetPct: "0.0000", excessPp: "0.0001" });
  });

  it("a split between base and horizon gives the same return as the unsplit series", () => {
    const db = new Database(":memory:");
    migrate(db);
    const ins = db.prepare("INSERT INTO price_bar (ticker, date, close_raw, split_factor, source) VALUES (?, ?, ?, ?, 'test')");
    const plain = bars("2026-08-03", "2026-12-03", (d) => (d >= "2026-09-16" ? "110" : "100"));
    for (const b of plain) ins.run("PLN", b.date, b.closeAdj, "1");
    // The same stock with a 2-for-1 split effective 2026-09-01: raw closes from then on are halved.
    for (const b of plain) ins.run("SPL", b.date, b.date >= "2026-09-01" ? new Intl.NumberFormat("en", { useGrouping: false, maximumFractionDigits: 4 }).format(Number(b.closeAdj) / 2) : b.closeAdj, b.date === "2026-09-01" ? "2" : "1");
    const spy = bars("2026-08-03", "2026-12-03");
    const a = only30(computeReturns(getBars(db, "PLN"), spy, FILED, [30], TODAY));
    const s = only30(computeReturns(getBars(db, "SPL"), spy, FILED, [30], TODAY));
    expect(s.retPct).toBe("10.0000");
    expect(s.retPct).toBe(a.retPct);
    expect(s.baseClose).toBe("50");
  });
});

describe("benchmark on the same dates", () => {
  const stock = bars("2026-08-03", "2026-12-03", priced);

  it("never compares a mismatched date: a benchmark short of the stock's price date stays pending", () => {
    const spy = bars("2026-08-03", "2026-09-15");
    expect(only30(computeReturns(stock, spy, FILED, [30], TODAY))).toMatchObject({ status: "pending", retPct: null, benchRetPct: null });
  });

  it("takes the price date from the benchmark's calendar: a stock-only bar is ignored", () => {
    const spy = without(bars("2026-08-03", "2026-12-03"), "2026-09-16");
    const s = bars("2026-08-03", "2026-12-03", (d) => (d === "2026-09-15" ? "107" : "100"));
    expect(only30(computeReturns(s, spy, FILED, [30], TODAY))).toMatchObject({ status: "ok", priceDate: "2026-09-15", retPct: "7.0000", benchRetPct: "0.0000" });
  });
});

describe("missing_bar versus pending", () => {
  const spy = bars("2026-08-03", "2026-12-03");

  it("a one-day halt on the price date -> missing_bar", () => {
    const s = without(bars("2026-08-03", "2026-12-03", priced), "2026-09-16");
    expect(only30(computeReturns(s, spy, FILED, [30], TODAY))).toMatchObject({ status: "unavailable", reason: "missing_bar", retPct: null });
  });

  it("a halt on the base date -> missing_bar for every horizon", () => {
    const s = without(bars("2026-08-03", "2026-12-03", priced), "2026-08-17");
    expect(computeReturns(s, spy, FILED, [30, 90], TODAY).map((r) => [r.status, r.reason])).toEqual([["unavailable", "missing_bar"], ["unavailable", "missing_bar"]]);
  });

  it("an IPO after the filing (first bar after the base date) -> missing_bar", () => {
    const s = bars("2026-08-20", "2026-12-03", priced);
    expect(only30(computeReturns(s, spy, FILED, [30], TODAY))).toMatchObject({ status: "unavailable", reason: "missing_bar" });
  });

  it("data not yet arrived is pending, not missing_bar", () => {
    const s = bars("2026-08-03", "2026-08-14");
    expect(only30(computeReturns(s, spy, FILED, [30], "2026-08-20"))).toMatchObject({ status: "pending", reason: null });
    expect(only30(computeReturns([], spy, FILED, [30], "2026-08-20"))).toMatchObject({ status: "pending", reason: null });
  });
});

describe("no_bars_after", () => {
  const spy = bars("2026-08-03", "2026-12-31");
  const delisted = bars("2026-08-03", "2026-09-10", priced); // last bar before the 30d target 2026-09-16

  it("is unavailable once 10 business days have passed since the target", () => {
    // Business days after 2026-09-16: 17,18,21,22,23,24,25,28,29,30 -> the 10th is 09-30.
    expect(only30(computeReturns(delisted, spy, FILED, [30], "2026-09-29")).status).toBe("pending");
    expect(only30(computeReturns(delisted, spy, FILED, [30], "2026-09-30"))).toMatchObject({ status: "unavailable", reason: "no_bars_after" });
  });

  it("keeps the 30-day result when it was already mature", () => {
    const s = bars("2026-08-03", "2026-09-30", priced);
    expect(computeReturns(s, spy, FILED, [30, 90], "2026-12-20").map((r) => [r.status, r.reason])).toEqual([["ok", null], ["unavailable", "no_bars_after"]]);
  });

  it("does not fire while the benchmark is stale too (a data outage, not a delisting)", () => {
    const staleSpy = bars("2026-08-03", "2026-09-10");
    expect(only30(computeReturns(delisted, staleSpy, FILED, [30], "2026-12-20")).status).toBe("pending");
  });
});

describe("negative zero", () => {
  const flat = bars("2026-08-03", "2026-12-03");

  it("a tiny negative return is 0.0000, never -0.0000", () => {
    const s = bars("2026-08-03", "2026-12-03", (d) => (d >= "2026-09-16" ? "99.999999" : "100"));
    const r = only30(computeReturns(s, flat, FILED, [30], TODAY));
    expect(r).toMatchObject({ retPct: "0.0000", benchRetPct: "0.0000", excessPp: "0.0000" });
  });

  it("a tiny negative benchmark return and equal returns give excess 0.0000", () => {
    const down = (d: string) => (d >= "2026-09-16" ? "99.9999" : "100");
    const r = only30(computeReturns(bars("2026-08-03", "2026-12-03", down), bars("2026-08-03", "2026-12-03", down), FILED, [30], TODAY));
    expect(r).toMatchObject({ retPct: "-0.0001", benchRetPct: "-0.0001", excessPp: "0.0000" });
    const tiny = bars("2026-08-03", "2026-12-03", (d) => (d >= "2026-09-16" ? "99.99999" : "100"));
    expect(only30(computeReturns(flat, tiny, FILED, [30], TODAY))).toMatchObject({ retPct: "0.0000", benchRetPct: "0.0000", excessPp: "0.0000" });
  });

  it("no result field ever reads -0.0000", () => {
    for (const end of ["99.99999", "99.9999", "100.00001"]) {
      const s = bars("2026-08-03", "2026-12-03", (d) => (d >= "2026-09-16" ? end : "100"));
      const r = only30(computeReturns(s, flat, FILED, [30], TODAY));
      expect([r.retPct, r.benchRetPct, r.excessPp].join(" ")).not.toContain("-0.0000");
    }
  });
});

describe("horizonsToCompute", () => {
  const row = (status: "ok" | "pending" | "unavailable", reason: StoredHorizon["reason"] = null): StoredHorizon => ({ status, reason });

  it("computes missing and pending rows; ok is final", () => {
    expect(horizonsToCompute(new Map([[30, row("ok")], [90, row("pending")]]), [30, 90])).toEqual([90]);
    expect(horizonsToCompute(new Map(), [30, 90])).toEqual([30, 90]);
  });

  it("retries missing_bar and no_bars_after; out_of_range, no_price_ticker and not_found stay final", () => {
    const m = (reason: StoredHorizon["reason"]) => new Map([[30, row("unavailable", reason)]]);
    expect(horizonsToCompute(m("missing_bar"), [30])).toEqual([30]);
    expect(horizonsToCompute(m("no_bars_after"), [30])).toEqual([30]);
    for (const r of ["out_of_range", "no_price_ticker", "not_found"] as const) expect(horizonsToCompute(m(r), [30])).toEqual([]);
  });

  it("--recompute asks for everything", () => {
    const all = new Map([[30, row("ok")], [90, row("unavailable", "out_of_range")]]);
    expect(horizonsToCompute(all, [30, 90], true)).toEqual([30, 90]);
  });

  it("a backfilled bar heals missing_bar to ok", () => {
    const spy = bars("2026-08-03", "2026-12-03");
    const halted = without(bars("2026-08-03", "2026-12-03", priced), "2026-09-16");
    const first = only30(computeReturns(halted, spy, FILED, [30], TODAY));
    expect(first).toMatchObject({ status: "unavailable", reason: "missing_bar" });
    const stored = new Map([[30, { status: first.status, reason: first.reason }]]);
    expect(horizonsToCompute(stored, [30])).toEqual([30]);
    const healed = only30(computeReturns(bars("2026-08-03", "2026-12-03", priced), spy, FILED, [30], TODAY));
    expect(healed).toMatchObject({ status: "ok", reason: null, retPct: "10.0000" });
  });
});
