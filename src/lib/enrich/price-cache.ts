import type Database from "better-sqlite3";
import { isBusinessDay } from "../sec/lag.ts";
import { normalizeTicker } from "../sec/ticker.ts";
import { addDays } from "../signals/dates.ts";
import { D } from "./metric.ts";
import { PriceProviderError, type PriceBar, type PriceProvider } from "./price-provider.ts";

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

/** Cached bars for a ticker, ascending; the last `limit` when given. */
export function getBars(db: Database.Database, ticker: string, limit?: number): PriceBar[] {
  const rows = db
    .prepare(
      `SELECT date, close_adj AS closeAdj FROM (
         SELECT date, close_adj FROM price_bar WHERE ticker = ? ORDER BY date DESC LIMIT ?
       ) ORDER BY date`,
    )
    .all(canonical(ticker), limit ?? -1) as PriceBar[];
  return rows;
}

/** The most recent trading day strictly before `today`: today's own bar is not assumed to exist yet. */
export function lastExpectedBar(today: string): string {
  let d = addDays(today, -1);
  while (!isBusinessDay(d)) d = addDays(d, -1);
  return d;
}

function validate(bars: PriceBar[], today: string): PriceBar[] {
  for (const b of bars) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(b.date) || !/^\d+(\.\d+)?$/.test(b.closeAdj) || new D(b.closeAdj).lte(0)) {
      throw new PriceProviderError("bad_response", "provider returned an invalid bar");
    }
  }
  return bars.filter((b) => b.date <= today);
}

/**
 * Bring a ticker's cached bars up to date with at most one provider request (two when a split forces a refetch),
 * and none when the cache already reaches the last expected trading day or the ticker was fetched today.
 *
 * - First call: about a year of closes (WINDOW_DAYS). Later calls: from the last cached date.
 * - Split protection: the incremental request starts AT the last cached date, so the same response carries that bar
 *   again. If its adjusted close differs from the stored one, earlier bars were re-adjusted (a split), so the window
 *   is refetched and replaced. A dividend-adjusted series changes on every ex-dividend date and so triggers a full
 *   refetch then; that is acceptable (rare, and one more call).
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
  const fetchedOn = db.prepare("SELECT last_fetched_on FROM price_fetch WHERE ticker = ?").pluck().get(ticker) as string | undefined;
  if ((cached && cached >= lastExpectedBar(today)) || fetchedOn === today) {
    prune();
    return { calls: 0, added: 0, refetched: false, lastBar: cached };
  }

  const insert = db.prepare("INSERT OR REPLACE INTO price_bar (ticker, date, close_adj, source) VALUES (?, ?, ?, ?)");
  const markFetched = db.prepare("INSERT OR REPLACE INTO price_fetch (ticker, last_fetched_on) VALUES (?, ?)");
  let calls = 1;
  let refetched = false;
  opts.onCall?.();
  let bars = validate(await provider.dailyCloses(ticker, cached ?? cutoff, today), today);

  if (cached) {
    const overlap = bars.find((b) => b.date === cached);
    const stored = db.prepare("SELECT close_adj FROM price_bar WHERE ticker = ? AND date = ?").pluck().get(ticker, cached) as string;
    if (overlap && !new D(overlap.closeAdj).toDecimalPlaces(4).eq(new D(stored).toDecimalPlaces(4))) {
      calls = 2;
      refetched = true;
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
      insert.run(ticker, b.date, b.closeAdj, provider.name);
      added++;
    }
    markFetched.run(ticker, today);
    prune();
  })();
  return { calls, added, refetched, lastBar: lastBar() };
}
