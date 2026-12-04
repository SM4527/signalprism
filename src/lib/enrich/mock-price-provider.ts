import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { normalizeTicker } from "../sec/ticker.ts";
import { addDays } from "../signals/dates.ts";
import { daysBetween } from "./metric.ts";
import { PriceProviderError, type PriceBar, type PriceProvider } from "./price-provider.ts";

const fileSchema = z.object({
  ticker: z.string().min(1),
  bars: z.array(z.object({ date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), closeAdj: z.string().regex(/^\d+(\.\d+)?$/) })),
});

export const DEFAULT_PRICE_FIXTURES = join(process.cwd(), "tests", "fixtures", "prices");

export interface MockPriceOptions {
  /** Fixture folder; the sample stack mounts `tests/fixtures` like the Form 4 fixtures. */
  dir?: string;
  /** When set, shift every series by whole weeks so its last bar lands in the last week before this date (weekdays stay weekdays). */
  today?: string;
}

/** Reads `tests/fixtures/prices/*.json`, keyed by the `ticker` field inside each file. Used by the sample stack and tests. */
export class MockPriceProvider implements PriceProvider {
  name = "mock";
  private series = new Map<string, PriceBar[]>();

  constructor(opts: MockPriceOptions = {}) {
    const dir = opts.dir ?? DEFAULT_PRICE_FIXTURES;
    for (const file of readdirSync(dir).filter((f) => f.endsWith(".json")).sort()) {
      const parsed = fileSchema.parse(JSON.parse(readFileSync(join(dir, file), "utf8")));
      let bars = [...parsed.bars].sort((a, b) => a.date.localeCompare(b.date));
      if (opts.today && bars.length) {
        const shift = Math.floor((daysBetween(bars[bars.length - 1].date, opts.today) - 1) / 7) * 7;
        bars = bars.map((b) => ({ ...b, date: addDays(b.date, shift) }));
      }
      this.series.set(normalizeTicker(parsed.ticker, "")!, bars);
    }
  }

  async dailyCloses(ticker: string, from: string, to: string): Promise<PriceBar[]> {
    const bars = this.series.get(normalizeTicker(ticker, "") ?? "");
    if (!bars) throw new PriceProviderError("not_found", `no mock prices for ${ticker}`);
    return bars.filter((b) => b.date >= from && b.date <= to).map((b) => ({ ...b }));
  }
}
