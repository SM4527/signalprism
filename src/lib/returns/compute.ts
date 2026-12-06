import { D, fmtRatio4 } from "../enrich/metric.ts";
import type { PriceBar } from "../enrich/price-provider.ts";
import { lagDays } from "../sec/lag.ts";
import { addDays } from "../signals/dates.ts";
import type { HorizonResult, ReturnReason, ReturnStatus } from "./types.ts";

/** Business days past the target without a new stock bar before the stock counts as gone (acquired, delisted). */
export const NO_BARS_AFTER_DAYS = 10;

const blank = (days: number): HorizonResult => ({
  days, status: "pending", reason: null, baseDate: null, targetDate: null, priceDate: null, baseClose: null,
  close: null, benchBaseClose: null, benchClose: null, retPct: null, benchRetPct: null, excessPp: null,
});

/** 4 decimals, never "-0.0000": a negative that rounds to zero is zero. */
const four = (d: InstanceType<typeof D>): string => fmtRatio4(d).replace(/^-(0\.0+)$/, "$1");

const pct = (close: string, base: string) => new D(close).div(base).minus(1).times(100);

/**
 * Price return of a stock and of the benchmark over each horizon after a filing. Pure: no I/O, no clock.
 *
 * - Trading days are the days the benchmark has a bar. Base date = the first of them after `filedAt` (for a 4/A
 *   chain the caller passes the earliest filing date). Target = base + N calendar days; price date = the last
 *   benchmark bar on or before the target. The stock and the benchmark are read on exactly those two dates.
 * - Mature only when the target is on or before the latest bar of both series; until then `pending`.
 * - Stock has bars after a needed date but none on it (halt, recent IPO) -> `unavailable` / `missing_bar`.
 *   Its data not having reached that date yet -> `pending`.
 * - Stock's latest bar is before the target while the benchmark has reached it and NO_BARS_AFTER_DAYS business
 *   days have passed since the target -> `unavailable` / `no_bars_after`.
 * - The caller must pass bars only after a successful `ensureBars`, or one already done today. Stale bars would
 *   read as a delisting. The 4b job enforces this.
 * - Every close comes from the two arrays given (each from one `getBars` call), never from a stored close.
 * - Results are per horizon: a mature 30-day result does not wait for the 90-day one.
 * - Whether to recompute a stored row is `horizonsToCompute`'s job: an `ok` row is final.
 */
export function computeReturns(bars: PriceBar[], benchBars: PriceBar[], filedAt: string, horizons: number[], today: string): HorizonResult[] {
  const out = horizons.map(blank);
  const bench = new Map(benchBars.map((b) => [b.date, b.closeAdj]));
  const stock = new Map(bars.map((b) => [b.date, b.closeAdj]));
  const benchDates = benchBars.map((b) => b.date).sort();
  const benchLatest = benchDates.at(-1) ?? null;
  const stockLatest = bars.reduce<string | null>((m, b) => (m === null || b.date > m ? b.date : m), null);

  const baseDate = benchDates.find((d) => d > filedAt) ?? null;
  if (baseDate === null) return out;
  const benchBase = bench.get(baseDate)!;
  const stockBase = stock.get(baseDate);
  const stockAfterBase = stockLatest !== null && stockLatest > baseDate;

  return out.map((r) => {
    const targetDate = addDays(baseDate, r.days);
    const res: HorizonResult = { ...r, baseDate, targetDate, benchBaseClose: benchBase };
    const unavailable = (reason: "missing_bar" | "no_bars_after"): HorizonResult => ({ ...res, status: "unavailable" as ReturnStatus, reason });

    if (stockBase === undefined && stockAfterBase) return unavailable("missing_bar");
    if (stockBase !== undefined) res.baseClose = stockBase;

    if (stockLatest === null || stockLatest < targetDate) {
      const gone = benchLatest !== null && benchLatest >= targetDate && lagDays(targetDate, today) >= NO_BARS_AFTER_DAYS;
      return gone ? unavailable("no_bars_after") : res;
    }
    if (benchLatest === null || benchLatest < targetDate) return res;

    const priceDate = benchDates.filter((d) => d <= targetDate).at(-1)!;
    const close = stock.get(priceDate);
    if (close === undefined) return unavailable("missing_bar");
    if (stockBase === undefined) return res; // unreachable: no stock base with later bars is handled above
    const benchClose = bench.get(priceDate)!;
    const ret = pct(close, stockBase);
    const benchRet = pct(benchClose, benchBase);
    return {
      ...res, status: "ok", priceDate, close, benchClose,
      retPct: four(ret), benchRetPct: four(benchRet), excessPp: four(new D(four(ret)).minus(four(benchRet))),
    };
  });
}

export interface StoredHorizon {
  status: ReturnStatus;
  reason: ReturnReason | null;
}

/** `unavailable` reasons worth another look when the ticker is processed anyway: a bar can be backfilled, a feed can resume. */
const RETRYABLE: ReadonlySet<ReturnReason | null> = new Set(["missing_bar", "no_bars_after"]);

/**
 * Which horizons to (re)compute for a ticker that is being processed anyway. An `ok` row is final. A missing or
 * `pending` row is computed; so is an `unavailable` one with reason `missing_bar` or `no_bars_after` (the same
 * bars are read, so this costs no provider call). `out_of_range`, `no_price_ticker` and `not_found` are final.
 * `recompute` (the script's --recompute) asks for everything again.
 *
 * Whether a ticker is processed at all is the caller's call: a ticker whose rows are all final or unavailable
 * is not fetched just to retry them.
 */
export function horizonsToCompute(existing: ReadonlyMap<number, StoredHorizon>, horizons: number[], recompute = false): number[] {
  return horizons.filter((h) => {
    const row = existing.get(h);
    return recompute || !row || row.status === "pending" || (row.status === "unavailable" && RETRYABLE.has(row.reason));
  });
}
