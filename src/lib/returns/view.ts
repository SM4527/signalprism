import type Database from "better-sqlite3";
import type { ReturnReason, ReturnStatus } from "./types.ts";

/** One horizon as stored; decimals stay strings. */
export interface HorizonView {
  days: number;
  status: ReturnStatus;
  reason: ReturnReason | null;
  targetDate: string | null;
  priceDate: string | null;
  retPct: string | null;
  benchRetPct: string | null;
  excessPp: string | null;
}

/** What the UI (and later the API) shows for one signal: price return after filing, split-adjusted, dividends excluded. */
export interface ReturnsView {
  benchmark: string | null;
  /** First trading day after the filing (of the 4/A chain's earliest filing), once known. */
  baseDate: string | null;
  horizons: HorizonView[];
}

const CHUNK = 500;

/** The `signal_return` rows of these signals, grouped per signal, horizons in ascending order. Signals without rows are absent. */
export function loadReturns(db: Database.Database, ids: number[]): Map<number, ReturnsView> {
  const out = new Map<number, ReturnsView>();
  for (let i = 0; i < ids.length; i += CHUNK) {
    const part = ids.slice(i, i + CHUNK);
    const rows = db
      .prepare(
        `SELECT signal_id, horizon_days, status, reason, bench_ticker, base_date, target_date, price_date, ret_pct, bench_ret_pct, excess_pp
         FROM signal_return WHERE signal_id IN (${part.map(() => "?").join(",")}) ORDER BY signal_id, horizon_days`,
      )
      .all(...part) as {
        signal_id: number; horizon_days: number; status: ReturnStatus; reason: ReturnReason | null; bench_ticker: string | null;
        base_date: string | null; target_date: string | null; price_date: string | null; ret_pct: string | null; bench_ret_pct: string | null; excess_pp: string | null;
      }[];
    for (const r of rows) {
      const v = out.get(r.signal_id) ?? { benchmark: null, baseDate: null, horizons: [] };
      v.benchmark ??= r.bench_ticker;
      v.baseDate ??= r.base_date;
      v.horizons.push({
        days: r.horizon_days, status: r.status, reason: r.reason, targetDate: r.target_date, priceDate: r.price_date,
        retPct: r.ret_pct, benchRetPct: r.bench_ret_pct, excessPp: r.excess_pp,
      });
      out.set(r.signal_id, v);
    }
  }
  return out;
}

/** The benchmark to name in a column header: the first row's own, else the configured one (an empty or all-not-eligible list). */
export function benchmarkName(rows: { returns: ReturnsView | null }[], configured: string): string {
  return rows.find((r) => r.returns?.benchmark)?.returns?.benchmark ?? configured;
}
