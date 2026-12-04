import type Database from "better-sqlite3";
import { isBusinessDay } from "../sec/lag.ts";
import { normalizeTicker } from "../sec/ticker.ts";
import { addDays } from "../signals/dates.ts";
import { D } from "./metric.ts";
import { PriceProviderError, type PriceBar, type PriceProvider, type RawBar } from "./price-provider.ts";

/** First fetch and full refetch ask for this many calendar days: about 275 trading days, enough for a 252-bar year. */
export const WINDOW_DAYS = 400;

export interface EnsureResult {
  /** Provider requests made by this call: 0 on a cache hit, 1 for a fetch, 2 when a split forced a refetch. */
  calls: number;
  added: number;
  /** True when the whole window was replaced because the overlap bar changed. */
  refetched: boolean;
  lastBar: string | null;
}

const canonical = (ticker: string): string => {
  const t = normalizeTicker(ticker, "");
  if (!t) throw new PriceProviderError("not_found", "empty ticker");
  return t;
};

/**
 * Cached bars for a ticker, ascending, split-adjusted; the last `limit` when given. The adjusted close of a date is
 * its raw close divided by the product of the split factors of the bars strictly after it, so the ex-date bar itself is
 * unchanged and the day before is divided by the factor. Computed here, never stored: a new split recomputes locally.
 */
export function getBars(db: Database.Database, ticker: string, limit?: number): PriceBar[] {
  const rows = db
    .prepare("SELECT date, close_raw, split_factor FROM price_bar WHERE ticker = ? ORDER BY date")
    .all(canonical(ticker)) as { date: string; close_raw: string; split_factor: string }[];
  const out: PriceBar[] = new Array(rows.length);
  let later = new D(1);
  for (let i = rows.length - 1; i >= 0; i--) {
    out[i] = { date: rows[i].date, closeAdj: new D(rows[i].close_raw).div(later).toDecimalPlaces(6).toFixed() };
    later = later.times(rows[i].split_factor);
  }
  return limit === undefined ? out : out.slice(-limit);
}

/** The most recent trading day strictly before `today`: today's own bar is not assumed to exist yet. */
export function lastExpectedBar(today: string): string {
  let d = addDays(today, -1);
  while (!isBusinessDay(d)) d = addDays(d, -1);
  return d;
}

const DEC = /^\d+(\.\d+)?$/;

function validate(bars: RawBar[], today: string): RawBar[] {
  for (const b of bars) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(b.date) || !DEC.test(b.close) || !DEC.test(b.splitFactor) || new D(b.close).lte(0) || new D(b.splitFactor).lte(0)) {
      throw new PriceProviderError("bad_response", "provider returned an invalid bar");
    }
  }
  return bars.filter((b) => b.date <= today);
}

/** Whether `ensureBars` would send a provider request today: the cache stops before the last trading day and the ticker was not fetched today. */
export function priceRequestNeeded(db: Database.Database, tickerIn: string, today: string): boolean {
  const ticker = canonical(tickerIn);
  const cached = db.prepare("SELECT max(date) FROM price_bar WHERE ticker = ?").pluck().get(ticker) as string | null;
  const fetchedOn = db.prepare("SELECT last_fetched_on FROM price_fetch WHERE ticker = ?").pluck().get(ticker) as string | undefined;
  return !((cached && cached >= lastExpectedBar(today)) || fetchedOn === today);
}

/**
 * Bring a ticker's cached bars up to date with at most one provider request (two when a split forces a refetch),
 * and none when the cache already reaches the last expected trading day or the ticker was fetched today.
 *
 * - First call: about a year of closes (WINDOW_DAYS). Later calls: from the last cached date.
 * - Splits are handled locally: bars carry their split factor and `getBars` divides earlier closes by it, so a new
 *   split arrives with the next incremental fetch and costs no extra request.
 * - Data corrections: the incremental request starts AT the last cached date, so the same response carries that bar
 *   again. If its raw close differs from the stored one (4 decimals), the provider corrected its data, so the
 *   window is refetched and replaced (a second request).
 * - Rows older than WINDOW_DAYS are pruned on every call. A provider error leaves the cache as it was.
 * - `onCall` runs just before each provider request (so a failed request is still counted).
 */
export async function ensureBars(
  db: Database.Database,
  provider: PriceProvider,
  tickerIn: string,
  today: string,
  opts: { onCall?: () => void } = {},
): Promise<EnsureResult> {
  const ticker = canonical(tickerIn);
  const cutoff = addDays(today, -WINDOW_DAYS);
  const lastBar = () =>
    (db.prepare("SELECT max(date) FROM price_bar WHERE ticker = ?").pluck().get(ticker) as string | null) ?? null;
  const prune = () => db.prepare("DELETE FROM price_bar WHERE ticker = ? AND date < ?").run(ticker, cutoff);

  const cached = lastBar();
  if (!priceRequestNeeded(db, ticker, today)) {
    prune();
    return { calls: 0, added: 0, refetched: false, lastBar: cached };
  }

  const insert = db.prepare("INSERT OR REPLACE INTO price_bar (ticker, date, close_raw, split_factor, source) VALUES (?, ?, ?, ?, ?)");
  const markFetched = db.prepare("INSERT OR REPLACE INTO price_fetch (ticker, last_fetched_on) VALUES (?, ?)");
  let calls = 1;
  let refetched = false;
  provider.preflight?.(new Date());
  opts.onCall?.();
  let bars = validate(await provider.dailyCloses(ticker, cached ?? cutoff, today), today);

  if (cached) {
    const overlap = bars.find((b) => b.date === cached);
    const stored = db.prepare("SELECT close_raw FROM price_bar WHERE ticker = ? AND date = ?").pluck().get(ticker, cached) as string;
    if (overlap && !new D(overlap.close).toDecimalPlaces(4).eq(new D(stored).toDecimalPlaces(4))) {
      calls = 2;
      refetched = true;
      provider.preflight?.(new Date());
      opts.onCall?.();
      bars = validate(await provider.dailyCloses(ticker, cutoff, today), today);
    }
  }

  let added = 0;
  db.transaction(() => {
    if (refetched) db.prepare("DELETE FROM price_bar WHERE ticker = ?").run(ticker);
    for (const b of bars) {
      if (b.date < cutoff) continue;
      if (!refetched && cached && b.date <= cached) continue;
      insert.run(ticker, b.date, b.close, b.splitFactor, provider.name);
      added++;
    }
    markFetched.run(ticker, today);
    prune();
  })();
  return { calls, added, refetched, lastBar: lastBar() };
}
