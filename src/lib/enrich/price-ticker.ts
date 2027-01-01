import type Database from "better-sqlite3";
import { isCommonTicker, normalizeTicker } from "../sec/ticker.ts";

/** Exchanges whose tickers are priced by the providers; OTC and unknown are not. */
const LISTED = /^(nasdaq|nyse|cboe|bats|amex|nyse american|nyse arca)$/i;
/** An OTC foreign ordinary or ADR: five letters ending in F or Y. Only a fallback for tickers the exchange file does not list. */
const OTC_SHAPE = /^[A-Z]{4}[FY]$/;

/** 0 = exchange-listed, 1 = unknown exchange, 2 = unknown and shaped like an OTC foreign line, 3 = OTC (per the exchange file). */
function rank(ticker: string, exchange: string | null): number {
  if (exchange !== null) return LISTED.test(exchange) ? 0 : 3;
  return OTC_SHAPE.test(ticker) ? 2 : 1;
}

/**
 * The one ticker a company is shown under in lists: its exchange-listed common ticker (same ranking as the price ticker
 * rule: TSM over TSMWF, AQN over AGQPF), ties to the shorter, then the alphabetically first (GOOG over GOOGL). Null when
 * the ticker map has no common ticker for the CIK.
 */
export function pickListedTicker(db: Database.Database, cik: string): string | null {
  const rows = (db.prepare("SELECT m.ticker, x.exchange FROM ticker_map m LEFT JOIN ticker_exchange x ON x.ticker = m.ticker WHERE m.cik = ?").all(cik) as { ticker: string; exchange: string | null }[]).filter((r) =>
    isCommonTicker(r.ticker),
  );
  if (rows.length === 0) return null;
  return rows.reduce((a, b) => {
    const [ra, rb] = [rank(a.ticker, a.exchange), rank(b.ticker, b.exchange)];
    if (ra !== rb) return ra < rb ? a : b;
    return a.ticker.length !== b.ticker.length ? (a.ticker.length < b.ticker.length ? a : b) : a.ticker < b.ticker ? a : b;
  }).ticker;
}

interface Listing {
  ticker: string;
  exchange: string | null;
}

/** `pickPriceTicker` over an issuer's already loaded `ticker_map` rows. */
function choosePriceTicker(rows: Listing[], cik: string, signalTicker: string | null): string | null {
  const own = normalizeTicker(signalTicker, cik);
  if (!own) return null;
  const own1 = rows.find((r) => r.ticker === own);
  const all = [{ ticker: own, exchange: own1?.exchange ?? null }, ...rows.filter((r) => r.ticker !== own && isCommonTicker(r.ticker))];
  const best = all.reduce((a, b) => {
    const [ra, rb] = [rank(a.ticker, a.exchange), rank(b.ticker, b.exchange)];
    if (ra !== rb) return ra < rb ? a : b;
    if (a.ticker === own || b.ticker === own) return a.ticker === own ? a : b;
    return a.ticker.length !== b.ticker.length ? (a.ticker.length < b.ticker.length ? a : b) : a.ticker < b.ticker ? a : b;
  });
  return best.ticker;
}

/**
 * The ticker to look prices up under. An issuer can have several (TSM and TSMWF): prefer the exchange-listed one,
 * using `ticker_exchange` (from SEC's company_tickers_exchange.json); for a ticker that file has no entry for, fall
 * back to the five-letter F/Y shape. Ties keep the signal's own ticker, then the shorter, then the alphabetically first.
 * Preferred, warrant, unit and rights lines are never chosen. Null stays null.
 */
export function pickPriceTicker(db: Database.Database, cik: string, signalTicker: string | null): string | null {
  const rows = db.prepare("SELECT m.ticker, x.exchange FROM ticker_map m LEFT JOIN ticker_exchange x ON x.ticker = m.ticker WHERE m.cik = ?").all(cik) as Listing[];
  return choosePriceTicker(rows, cik, signalTicker);
}

/**
 * The ticker to show for each company: `pickPriceTicker`'s choice, else the stored one, with one query for all of them.
 * Display only: the API, pushes and stored rows keep the stored ticker.
 */
export function displayTickers(db: Database.Database, companies: { cik: string; ticker: string | null }[]): Map<string, string | null> {
  const ciks = [...new Set(companies.map((c) => c.cik))];
  const rows = db
    .prepare(`SELECT m.cik, m.ticker, x.exchange FROM ticker_map m LEFT JOIN ticker_exchange x ON x.ticker = m.ticker WHERE m.cik IN (${ciks.map(() => "?").join(",")})`)
    .all(...ciks) as (Listing & { cik: string })[];
  const byCik = Map.groupBy(rows, (r) => r.cik);
  return new Map(companies.map((c) => [c.cik, choosePriceTicker(byCik.get(c.cik) ?? [], c.cik, c.ticker) ?? c.ticker]));
}
