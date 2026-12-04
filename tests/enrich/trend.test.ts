import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { D } from "@/lib/enrich/metric";
import type { PriceBar } from "@/lib/enrich/price-provider";
import { computeTrend } from "@/lib/enrich/trend";
import { addDays } from "@/lib/signals/dates";

/** Consecutive calendar dates from 2025-01-01 (the math only looks at order) with the given closes. */
const bars = (closes: (number | string)[]): PriceBar[] =>
  closes.map((c, i) => ({ date: addDays("2025-01-01", i), closeAdj: String(c) }));
const seq = (n: number) => Array.from({ length: n }, (_, i) => i + 1);
/** A price fixture as adjusted bars (the fixtures carry raw closes with no splits, so close = adjusted close). */
const fixture = (name: string): PriceBar[] =>
  (JSON.parse(readFileSync(join(process.cwd(), "tests", "fixtures", "prices", `${name}.json`), "utf8")).bars as { date: string; close: string }[]).map((b) => ({
    date: b.date,
    closeAdj: b.close,
  }));

describe("200-day average", () => {
  it("is computed with exactly 200 bars", () => {
    const t = computeTrend(bars(seq(200)));
    expect(t.dma200).toEqual({ value: "100.5", reason: null });
    expect(t.close.value).toBe("200");
    expect(t.pctVsDma.value).toBe("99.0050"); // (200 − 100.5) ÷ 100.5 × 100 = 99.00497…
  });

  it("is null with 199 bars", () => {
    const t = computeTrend(bars(seq(199)));
    expect(t.dma200).toEqual({ value: null, reason: "insufficient_history" });
    expect(t.pctVsDma).toEqual({ value: null, reason: "insufficient_history" });
    expect(t.close.value).toBe("199");
  });

  it("averages only the latest 200 of more", () => {
    expect(computeTrend(bars(seq(201))).dma200.value).toBe("101.5"); // mean of 2..201
  });

  it("pct vs the average: above, below and level", () => {
    const base = Array(199).fill(100);
    const above = computeTrend(bars([...base, 110]));
    const below = computeTrend(bars([...base, 90]));
    const mean = (last: number) => new D(199 * 100 + last).div(200);
    expect(above.pctVsDma.value).toBe(new D(110).minus(mean(110)).div(mean(110)).times(100).toFixed(4));
    expect(new D(above.pctVsDma.value!).gt(0)).toBe(true);
    expect(new D(below.pctVsDma.value!).lt(0)).toBe(true);
    expect(computeTrend(bars(Array(200).fill(100))).pctVsDma.value).toBe("0.0000");
  });
});

describe("52-week range", () => {
  // 8 old bars at 500 fall outside the last 252; inside: lows of 80, highs of 120, last close 110.
  const inside = [...Array(250).fill(100), 80, 120, 110].slice(-252);
  const closes = [...Array(8).fill(500), ...[100, ...inside.slice(1)].slice(0, 252)];

  it("uses the last 252 bars: high, low and position", () => {
    const window = closes.slice(-252);
    const t = computeTrend(bars(closes));
    expect(closes).toHaveLength(260);
    expect(t.high52w.value).toBe(String(Math.max(...window)));
    expect(t.low52w.value).toBe(String(Math.min(...window)));
    expect(t.high52w.value).toBe("120"); // the 500s are outside the window
    expect(t.pos52w.value).toBe("75.0000"); // (110 − 80) ÷ (120 − 80) × 100
  });

  it("is 0 at the low and 100 at the high", () => {
    const base = Array(251).fill(100);
    expect(computeTrend(bars([...base.slice(0, 250), 120, 80])).pos52w.value).toBe("0.0000");
    expect(computeTrend(bars([...base.slice(0, 250), 80, 120])).pos52w.value).toBe("100.0000");
  });

  it("needs a full 252 bars: 252 works, 251 is null", () => {
    const ok = computeTrend(bars([...Array(251).fill(10), 20]));
    expect(ok.high52w.value).toBe("20");
    const short = computeTrend(bars([...Array(250).fill(10), 20]));
    expect(short.high52w).toEqual({ value: null, reason: "insufficient_history" });
    expect(short.low52w.reason).toBe("insufficient_history");
    expect(short.pos52w.reason).toBe("insufficient_history");
  });

  it("flat range: high = low gives no position (synthetic_flat)", () => {
    const t = computeTrend(fixture("synthetic_flat"));
    expect(t.high52w.value).toBe("50");
    expect(t.low52w.value).toBe("50");
    expect(t.pos52w).toEqual({ value: null, reason: "flat_range" });
    expect(t.dma200.value).toBe("50");
    expect(t.pctVsDma.value).toBe("0.0000");
  });
});

describe("short, unsorted and empty input", () => {
  it("short history (synthetic_short_history): close only", () => {
    const t = computeTrend(fixture("synthetic_short_history"));
    expect(fixture("synthetic_short_history")).toHaveLength(150);
    expect(t.close.value).not.toBeNull();
    expect(t.closeDate).toBe("2026-12-02");
    for (const m of [t.dma200, t.pctVsDma, t.high52w, t.low52w, t.pos52w]) expect(m).toEqual({ value: null, reason: "insufficient_history" });
  });

  it("sorts and keeps one bar per date (the last one given)", () => {
    const t = computeTrend([
      { date: "2026-01-03", closeAdj: "3" },
      { date: "2026-01-02", closeAdj: "2" },
      { date: "2026-01-03", closeAdj: "4" },
    ]);
    expect(t.close.value).toBe("4");
    expect(t.closeDate).toBe("2026-01-03");
  });

  it("empty input: no price, everything else null", () => {
    const t = computeTrend([]);
    expect(t.close).toEqual({ value: null, reason: "no_price" });
    expect(t.closeDate).toBeNull();
    expect(t.dma200.reason).toBe("insufficient_history");
  });

  it("a sample-stack series (ACMR) has all values and a position between 0 and 100", () => {
    const t = computeTrend(fixture("ACMR"));
    expect(t.dma200.value).not.toBeNull();
    const pos = new D(t.pos52w.value!);
    expect(pos.gte(0) && pos.lte(100)).toBe(true);
  });
});
