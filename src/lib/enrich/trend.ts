import { D, fmt4, fmtRatio4, missing, ok, type Dec, type Metric } from "./metric.ts";
import type { PriceBar } from "./price-provider.ts";

export const DMA_BARS = 200;
export const YEAR_BARS = 252;

export interface Trend {
  close: Metric;
  closeDate: string | null;
  dma200: Metric;
  /** (close − dma200) ÷ dma200 × 100 */
  pctVsDma: Metric;
  high52w: Metric;
  low52w: Metric;
  /** (close − low) ÷ (high − low) × 100: 0 at the low, 100 at the high. */
  pos52w: Metric;
}

/** Ascending by date, one bar per date (the last one given wins). */
function normalize(bars: PriceBar[]): PriceBar[] {
  const byDate = new Map<string, PriceBar>();
  for (const b of bars) byDate.set(b.date, b);
  return [...byDate.values()].sort((a, b) => a.date.localeCompare(b.date));
}

/**
 * Trend from split-adjusted daily closes (closes only, so the 52-week high and low are the highest and lowest
 * close). The 200-day average needs 200 bars and the 52-week range a full 252; fewer is null, never a partial window.
 */
export function computeTrend(input: PriceBar[]): Trend {
  const bars = normalize(input);
  if (!bars.length) {
    const none = missing("insufficient_history");
    return { close: missing("no_price"), closeDate: null, dma200: none, pctVsDma: none, high52w: none, low52w: none, pos52w: none };
  }
  const last = bars[bars.length - 1];
  const close = new D(last.closeAdj);

  let dma200: Metric = missing("insufficient_history");
  let pctVsDma: Metric = missing("insufficient_history");
  if (bars.length >= DMA_BARS) {
    const mean: Dec = bars.slice(-DMA_BARS).reduce((s, b) => s.plus(b.closeAdj), new D(0)).div(DMA_BARS);
    dma200 = ok(fmt4(mean));
    pctVsDma = ok(fmtRatio4(close.minus(mean).div(mean).times(100)));
  }

  let high52w: Metric = missing("insufficient_history");
  let low52w: Metric = missing("insufficient_history");
  let pos52w: Metric = missing("insufficient_history");
  if (bars.length >= YEAR_BARS) {
    const window = bars.slice(-YEAR_BARS).map((b) => new D(b.closeAdj));
    const high = D.max(...window);
    const low = D.min(...window);
    high52w = ok(fmt4(high));
    low52w = ok(fmt4(low));
    pos52w = high.eq(low) ? missing("flat_range") : ok(fmtRatio4(close.minus(low).div(high.minus(low)).times(100)));
  }
  return { close: ok(fmt4(close)), closeDate: last.date, dma200, pctVsDma, high52w, low52w, pos52w };
}
