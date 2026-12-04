import type Database from "better-sqlite3";
import { formatEt } from "../format.ts";

const hourOf = (at: Date) => at.toISOString().slice(0, 13);

/** Count one provider request in the current UTC hour. */
export function countPriceCall(db: Database.Database, provider: string, at: Date): void {
  db.prepare(
    `INSERT INTO price_call_hourly (hour_utc, provider, calls) VALUES (?, ?, 1)
     ON CONFLICT (hour_utc, provider) DO UPDATE SET calls = calls + 1`,
  ).run(hourOf(at), provider);
}

/** Requests made in the hour containing `at` (a live provider's hourly guard reads this). */
export function priceCallsInHour(db: Database.Database, provider: string, at: Date): number {
  return (db.prepare("SELECT calls FROM price_call_hourly WHERE hour_utc = ? AND provider = ?").pluck().get(hourOf(at), provider) as number | undefined) ?? 0;
}

/** Requests made on an Eastern-Time day (`YYYY-MM-DD`), summed over the UTC hours that fall in it. */
export function priceCallsOnEtDay(db: Database.Database, etDay: string, provider?: string): number {
  const rows = db
    .prepare(`SELECT hour_utc, calls FROM price_call_hourly ${provider ? "WHERE provider = ?" : ""}`)
    .all(...(provider ? [provider] : [])) as { hour_utc: string; calls: number }[];
  return rows.filter((r) => formatEt(`${r.hour_utc}:30:00Z`).slice(0, 10) === etDay).reduce((n, r) => n + r.calls, 0);
}

/** Distinct tickers requested from a provider in the UTC month of `at` (Tiingo's free tier allows 500 a month). */
export function uniqueTickersInMonth(db: Database.Database, provider: string, at: Date): number {
  return db
    .prepare("SELECT count(*) FROM price_ticker_month WHERE provider = ? AND month_utc = ?")
    .pluck()
    .get(provider, at.toISOString().slice(0, 7)) as number;
}
