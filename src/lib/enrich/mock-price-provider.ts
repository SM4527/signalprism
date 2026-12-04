import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { normalizeTicker } from "../sec/ticker.ts";
import { addDays } from "../signals/dates.ts";
import { D, daysBetween } from "./metric.ts";
import { PriceProviderError, type PriceProvider, type RawBar } from "./price-provider.ts";

const fileSchema = z.object({
  ticker: z.string().min(1),
  bars: z.array(z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), close: z.string().regex(/^\d+(\.\d+)?$/), splitFactor: z.string().regex(/^\d+(\.\d+)?$/).default("1") })),
});

export const DEFAULT_PRICE_FIXTURES = join(process.cwd(), "tests", "fixtures", "prices");

export interface MockPriceOptions {
  /** Fixture folder; the sample stack mounts `tests/fixtures` like the Form 4 fixtures. */
  dir?: string;
  /** When set, shift every series by whole weeks so its last bar lands in the last week before this date (weekdays stay weekdays). */
  today?: string;
  /**
   * Per ticker, the (date, price) points of the sample's seeded purchases. A series with anchors is scaled by the
   * median of price / close-on-that-date, so each buy price lands near its day's close (and inside the 52-week range).
   */
  anchors?: Map<string, { date: string; price: string }[]>;
}

/** Reads `tests/fixtures/prices/*.json`, keyed by the `ticker` field inside each file. Used by the sample stack and tests. */
export class MockPriceProvider implements PriceProvider {
  name = "mock";
  private series = new Map<string, RawBar[]>();

  constructor(opts: MockPriceOptions = {}) {
    const dir = opts.dir ?? DEFAULT_PRICE_FIXTURES;
    for (const file of readdirSync(dir).filter((f) => f.endsWith(".json")).sort()) {
      const parsed = fileSchema.parse(JSON.parse(readFileSync(join(dir, file), "utf8")));
      let bars = [...parsed.bars].sort((a, b) => a.date.localeCompare(b.date));
      if (opts.today && bars.length) {
        const shift = Math.floor((daysBetween(bars[bars.length - 1].date, opts.today) - 1) / 7) * 7;
        bars = bars.map((b) => ({ ...b, date: addDays(b.date, shift) }));
      }
      const key = normalizeTicker(parsed.ticker, "")!;
      const points = opts.anchors?.get(key);
      if (points?.length && bars.length) bars = anchorSeries(bars, points);
      this.series.set(key, bars);
    }
  }

  async dailyCloses(ticker: string, from: string, to: string): Promise<RawBar[]> {
    const bars = this.series.get(normalizeTicker(ticker, "") ?? "");
    if (!bars) throw new PriceProviderError("not_found", `no mock prices for ${ticker}`);
    return bars.filter((b) => b.date >= from && b.date <= to).map((b) => ({ ...b }));
  }
}

/** Scale a series by the median ratio of each anchor price to the close on (or just before) its date. */
export function anchorSeries(bars: RawBar[], points: { date: string; price: string }[]): RawBar[] {
  const close = (date: string) => (bars.filter((b) => b.date <= date).at(-1) ?? bars[0]).close;
  const ratios = points.map((p) => new D(p.price).div(close(p.date))).sort((a, b) => a.cmp(b));
  const mid = ratios.length >> 1;
  const scale = ratios.length % 2 ? ratios[mid] : ratios[mid - 1].plus(ratios[mid]).div(2);
  return bars.map((b) => ({ ...b, close: new D(b.close).times(scale).toDecimalPlaces(2).toFixed(2) }));
}
