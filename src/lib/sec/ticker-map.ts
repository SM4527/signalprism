import type Database from "better-sqlite3";
import { z } from "zod";
import { SecPaused, type SecClient } from "./client.ts";
import { normalizeTicker } from "./ticker.ts";

const WEEK_MS = 7 * 86_400_000;

const schema = z.record(z.string(), z.object({ cik_str: z.number(), ticker: z.string(), title: z.string() }));

/** `company_tickers_exchange.json`: column names in `fields`, one array per ticker in `data`. */
const exchangeSchema = z.object({ fields: z.array(z.string()), data: z.array(z.array(z.unknown())) });

/**
 * Fetch `company_tickers.json` through the shared client and store it, then `company_tickers_exchange.json` for the
 * exchange of each ticker (same client, so same User-Agent and limiter). A failed exchange file never fails the
 * refresh: the exchange stays as it was and the price-ticker choice falls back to its heuristic. SecPaused propagates.
 */
export async function refreshTickerMap(
  db: Database.Database,
  client: SecClient,
  archivesUrl: string,
  now: Date,
): Promise<number> {
  const n = storeTickerMap(db, await client.get(`${archivesUrl}/files/company_tickers.json`), now);
  try {
    await refreshTickerExchanges(db, client, archivesUrl);
  } catch (e) {
    if (e instanceof SecPaused) throw e;
  }
  return n;
}

/** Fetch `company_tickers_exchange.json` through the shared client and store it. Returns rows stored; throws on any failure. */
export async function refreshTickerExchanges(db: Database.Database, client: SecClient, archivesUrl: string): Promise<number> {
  return storeTickerExchanges(db, await client.get(`${archivesUrl}/files/company_tickers_exchange.json`));
}

/** Replace `ticker_exchange` with the contents of a `company_tickers_exchange.json` body. Returns rows stored. */
export function storeTickerExchanges(db: Database.Database, body: string): number {
  const doc = exchangeSchema.parse(JSON.parse(body));
  const col = (name: string) => doc.fields.indexOf(name);
  const [iTicker, iExchange] = [col("ticker"), col("exchange")];
  if (iTicker < 0 || iExchange < 0) throw new Error("company_tickers_exchange.json: unexpected fields");
  const set = db.prepare("INSERT INTO ticker_exchange (ticker, exchange) VALUES (?, ?) ON CONFLICT (ticker) DO UPDATE SET exchange = excluded.exchange");
  let n = 0;
  db.transaction(() => {
    db.prepare("DELETE FROM ticker_exchange").run();
    for (const row of doc.data) {
      const ticker = normalizeTicker(typeof row[iTicker] === "string" ? (row[iTicker] as string) : null, "");
      const exchange = typeof row[iExchange] === "string" && row[iExchange] !== "" ? (row[iExchange] as string) : null;
      if (ticker && exchange) n += set.run(ticker, exchange).changes;
    }
  })();
  return n;
}

/** Upsert `ticker_map` rows (one per ticker, normalized; a CIK can have several) from a `company_tickers.json` body. */
export function storeTickerMap(db: Database.Database, body: string, now: Date): number {
  const rows = Object.values(schema.parse(JSON.parse(body)));
  const put = db.prepare(
    `INSERT INTO ticker_map (ticker, cik, name, updated_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (ticker) DO UPDATE SET cik = excluded.cik, name = excluded.name, updated_at = excluded.updated_at`,
  );
  db.transaction(() => {
    for (const r of rows) {
      put.run(normalizeTicker(r.ticker, "") ?? r.ticker.toUpperCase(), String(r.cik_str).padStart(10, "0"), r.title, now.toISOString());
    }
  })();
  return rows.length;
}

/** True when the map is empty or its newest row is more than a week old. */
export function tickerMapStale(db: Database.Database, now: Date): boolean {
  const newest = db.prepare("SELECT max(updated_at) FROM ticker_map").pluck().get() as string | null;
  return !newest || now.getTime() - Date.parse(newest) > WEEK_MS;
}
