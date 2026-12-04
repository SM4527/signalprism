import type Database from "better-sqlite3";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Config } from "../config.ts";
import { getSecClient } from "../sec/shared-client.ts";
import { refreshTickerExchanges, refreshTickerMap, storeTickerExchanges, storeTickerMap, tickerMapStale } from "../sec/ticker-map.ts";

export const SAMPLE_TICKER_MAP = join("tests", "fixtures", "sample", "company_tickers.json");
export const SAMPLE_TICKER_EXCHANGES = join("tests", "fixtures", "sample", "company_tickers_exchange.json");

/** Make sure `ticker_map` is fresh: live mode asks SEC once, mock mode loads the fixture. Returns true when it loaded. */
export async function ensureTickerMap(db: Database.Database, config: Config, now: Date): Promise<boolean> {
  if (!tickerMapStale(db, now)) return false;
  if (config.DATA_MODE === "mock") {
    storeTickerMap(db, readFileSync(join(process.cwd(), SAMPLE_TICKER_MAP), "utf8"), now);
    storeTickerExchanges(db, readFileSync(join(process.cwd(), SAMPLE_TICKER_EXCHANGES), "utf8"));
  } else {
    await refreshTickerMap(db, getSecClient(config), config.SEC_ARCHIVES_URL, now);
  }
  return true;
}

const g = globalThis as { __signalprismExchangeTried?: boolean };

/**
 * An upgraded live database has an empty `ticker_exchange` until the weekly ticker-map refresh runs. Load it once, at
 * start, with the shared SEC client (same User-Agent and limiter). Never awaited by startup and never fatal: a failure
 * only leaves the price-ticker choice on its heuristic until the weekly refresh. Nothing in ticker lookup depends on it.
 * Returns the rows stored, 0 when it did nothing or failed.
 */
export async function ensureTickerExchanges(db: Database.Database, config: Config): Promise<number> {
  if (config.DATA_MODE !== "live" || g.__signalprismExchangeTried) return 0;
  if ((db.prepare("SELECT count(*) FROM ticker_exchange").pluck().get() as number) > 0) return 0;
  g.__signalprismExchangeTried = true;
  try {
    return await refreshTickerExchanges(db, getSecClient(config), config.SEC_ARCHIVES_URL);
  } catch (e) {
    console.log(`[startup] ticker exchanges not loaded: ${e instanceof Error ? e.constructor.name : "error"}`);
    return 0;
  }
}
