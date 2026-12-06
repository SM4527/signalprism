import type Database from "better-sqlite3";
import { formatEt } from "../format.ts";
import { errorClass } from "../enrich/facts-cache.ts";
import { priceRequestNeeded, ensureBars, getBars, lastExpectedBar } from "../enrich/price-cache.ts";
import { uniqueTickersInMonth } from "../enrich/price-calls.ts";
import { PriceProviderError, type PriceProvider } from "../enrich/price-provider.ts";
import { TIINGO_MONTHLY_TICKER_LIMIT } from "../enrich/tiingo-price-provider.ts";
import { normalizeTicker } from "../sec/ticker.ts";
import { addDays } from "../signals/dates.ts";
import { computeReturns, horizonsToCompute, type StoredHorizon } from "./compute.ts";
import { loadReturnCandidates, type ReturnCandidate } from "./eligibility.ts";
import { beatRun, finishRun, takeRunLock, type RunCounts, type RunKind, type StopReason } from "./run-lock.ts";
import type { HorizonResult, ReturnReason, ReturnStatus } from "./types.ts";

/** Tiingo's free tier allows 500 unique tickers a month; a run leaves this many unused. */
export const MONTHLY_TICKER_RESERVE = 100;

export interface FillOptions {
  now: Date;
  horizons: number[];
  benchmark: string;
  budgetMs: number;
  /** Process at most this many tickers (the benchmark not counted). */
  limit?: number;
  onlyTicker?: string;
  /** New unique provider tickers this run may use; null = no cap (providers without a monthly ticker limit). */
  maxNewTickers?: number | null;
  /** Reprocess every row (ok, and every unavailable reason incl. not_found) under the current rules. */
  recompute?: boolean;
  log?: (msg: string) => void;
  /** Called after each ticker: keeps the run lock fresh. */
  beat?: () => void;
}

export interface FillReport extends RunCounts {
  stopped: StopReason;
  /** The first ticker not processed when the run stopped early, for the resume hint. */
  resumeAfter: string | null;
  skippedLock?: boolean;
}

export const etDay = (now: Date): string => formatEt(now.toISOString()).slice(0, 10);

interface StoredRow extends StoredHorizon {
  horizon: number;
}

function storedRows(db: Database.Database): Map<number, Map<number, StoredRow>> {
  const rows = db.prepare("SELECT signal_id, horizon_days, status, reason FROM signal_return").all() as { signal_id: number; horizon_days: number; status: ReturnStatus; reason: ReturnReason | null }[];
  const out = new Map<number, Map<number, StoredRow>>();
  for (const r of rows) {
    if (!out.has(r.signal_id)) out.set(r.signal_id, new Map());
    out.get(r.signal_id)!.set(r.horizon_days, { horizon: r.horizon_days, status: r.status, reason: r.reason });
  }
  return out;
}

/**
 * Step 1: bring the rows in line with eligibility. Pending rows for eligible signals; final unavailable rows for the
 * rest, updating an existing pending or retryable row (so an aged-out signal's ticker is not fetched forever);
 * rows of signals that are no longer eligible (superseded, round trip, plan purchase) are deleted.
 */
export function syncRows(db: Database.Database, candidates: ReturnCandidate[], horizons: number[], benchmark: string, now: Date): void {
  const at = now.toISOString();
  const existing = storedRows(db);
  const insertPending = db.prepare("INSERT OR IGNORE INTO signal_return (signal_id, horizon_days, status, ticker, bench_ticker) VALUES (?, ?, 'pending', ?, ?)");
  const insertUnavail = db.prepare("INSERT OR IGNORE INTO signal_return (signal_id, horizon_days, status, reason, ticker, bench_ticker, computed_at) VALUES (?, ?, 'unavailable', ?, ?, ?, ?)");
  const toUnavail = db.prepare("UPDATE signal_return SET status = 'unavailable', reason = ?, computed_at = ?, error = NULL WHERE signal_id = ? AND horizon_days = ?");
  const heal = db.prepare("UPDATE signal_return SET status = 'pending', reason = NULL, ticker = ?, computed_at = NULL, error = NULL WHERE signal_id = ? AND horizon_days = ?");
  db.transaction(() => {
    for (const c of candidates) {
      const rows = existing.get(c.signalId);
      const e = c.eligibility;
      if (e.kind === "none") {
        if (rows) db.prepare("DELETE FROM signal_return WHERE signal_id = ?").run(c.signalId);
        continue;
      }
      for (const h of horizons) {
        const row = rows?.get(h);
        if (e.kind === "pending") {
          if (!row) insertPending.run(c.signalId, h, c.ticker, benchmark);
          else if (row.status === "unavailable" && row.reason === "no_price_ticker") heal.run(c.ticker, c.signalId, h);
        } else if (!row) insertUnavail.run(c.signalId, h, e.reason, c.ticker, benchmark, at);
        else if (row.status !== "ok" && row.reason !== e.reason) toUnavail.run(e.reason, at, c.signalId, h);
      }
    }
  })();
}

interface Work {
  ticker: string;
  signals: ReturnCandidate[];
}

/** A pending row is due when even its earliest possible target date has a bar: base >= filed + 1 day. */
const dueLower = (c: ReturnCandidate, h: number, today: string): boolean => addDays(c.chainFiledAt, 1 + h) <= lastExpectedBar(today);

/**
 * Tickers to process, most signals first. A ticker is processed only when it has a due pending row (or on
 * recompute, an existing ok or unavailable row too): a ticker whose rows are all ok or unavailable is never fetched
 * just to retry them, and one whose only pending rows are not yet due is never fetched.
 */
function tickersToProcess(candidates: ReturnCandidate[], rows: Map<number, Map<number, StoredRow>>, o: Pick<FillOptions, "horizons" | "recompute" | "onlyTicker">, today: string): Work[] {
  const by = new Map<string, ReturnCandidate[]>();
  for (const c of candidates) {
    if (c.eligibility.kind !== "pending" || !c.ticker) continue;
    if (o.onlyTicker && c.ticker !== o.onlyTicker) continue;
    by.set(c.ticker, [...(by.get(c.ticker) ?? []), c]);
  }
  const work: Work[] = [];
  for (const [ticker, signals] of by) {
    const due = signals.some((c) => o.horizons.some((h) => {
      const row = rows.get(c.signalId)?.get(h);
      if (row === undefined) return false;
      // Recompute covers existing rows that are due: ok, every unavailable reason (not_found included) and pending rows
      // past their earliest target date. A ticker whose only pending rows are not yet due is never fetched.
      return row.status === "pending" ? dueLower(c, h, today) : o.recompute === true;
    }));
    if (due) work.push({ ticker, signals });
  }
  return work.sort((a, b) => b.signals.length - a.signals.length || a.ticker.localeCompare(b.ticker));
}

const monthOf = (now: Date) => now.toISOString().slice(0, 7);
const inMonth = (db: Database.Database, provider: string, ticker: string, now: Date): boolean =>
  db.prepare("SELECT 1 FROM price_ticker_month WHERE provider = ? AND month_utc = ? AND ticker = ?").pluck().get(provider, monthOf(now), ticker) !== undefined;

/** New unique tickers a run may use on Tiingo: the monthly 500 less what is used and the reserve. Null for other providers. */
export function defaultNewTickerBudget(db: Database.Database, provider: PriceProvider, now: Date, requested?: number): number | null {
  if (provider.name !== "tiingo") return requested ?? null;
  const room = Math.max(0, TIINGO_MONTHLY_TICKER_LIMIT - MONTHLY_TICKER_RESERVE - uniqueTickersInMonth(db, provider.name, now));
  return requested === undefined ? room : Math.min(requested, room);
}

const countStatuses = (db: Database.Database): { ok: number; pending: number; unavailable: number } => {
  const r = Object.fromEntries((db.prepare("SELECT status, count(*) AS n FROM signal_return GROUP BY status").all() as { status: string; n: number }[]).map((x) => [x.status, x.n]));
  return { ok: r.ok ?? 0, pending: r.pending ?? 0, unavailable: r.unavailable ?? 0 };
};

function writeResult(db: Database.Database, signalId: number, ticker: string, bench: string, r: HorizonResult, at: string): void {
  db.prepare(
    `UPDATE signal_return SET status = ?, reason = ?, ticker = ?, base_date = ?, base_close = ?, target_date = ?, price_date = ?, close = ?,
       bench_ticker = ?, bench_base_close = ?, bench_close = ?, ret_pct = ?, bench_ret_pct = ?, excess_pp = ?, computed_at = ?, error = NULL
     WHERE signal_id = ? AND horizon_days = ?`,
  ).run(r.status, r.reason, ticker, r.baseDate, r.baseClose, r.targetDate, r.priceDate, r.close, bench, r.benchBaseClose, r.benchClose, r.retPct, r.benchRetPct, r.excessPp, at, signalId, r.days);
}

/**
 * The fill: rows, then per ticker `ensureBars` (the M9 cache: one provider request per ticker per day, the hourly and
 * daily guards, the cooldown) and a computation from one `getBars` read of the stock and one of the benchmark.
 * Stops cleanly on a guard, the monthly-ticker reserve, a benchmark failure or the time budget; what is left stays
 * pending. Never called from the poll path. Takes no run lock itself (see `runFill`).
 */
export async function fillReturns(db: Database.Database, provider: PriceProvider, o: FillOptions): Promise<FillReport> {
  const log = o.log ?? (() => {});
  const today = etDay(o.now);
  const at = o.now.toISOString();
  const bench = normalizeTicker(o.benchmark, "") ?? "SPY";
  const only = o.onlyTicker ? (normalizeTicker(o.onlyTicker, "") ?? undefined) : undefined;
  const candidates = loadReturnCandidates(db, today);
  syncRows(db, candidates, o.horizons, bench, o.now);

  const rows = storedRows(db);
  let work = tickersToProcess(candidates, rows, { horizons: o.horizons, recompute: o.recompute, onlyTicker: only }, today);
  if (o.limit !== undefined) work = work.slice(0, o.limit);

  const report: FillReport = { tickers: 0, calls: 0, ok: 0, pending: 0, unavailable: 0, stopped: "done", resumeAfter: null };
  const finish = (stopped: StopReason, next: string | null) => {
    Object.assign(report, countStatuses(db), { stopped, resumeAfter: next });
    return report;
  };
  if (work.length === 0) return finish("done", null); // nothing due: zero provider calls, the benchmark included

  const started = Date.now();
  let newTickers = 0;
  /** `ensureBars` for one ticker under the reserve and counters; returns null when the run must stop. */
  const fetchBars = async (ticker: string): Promise<{ stop: StopReason } | { error: PriceProviderError | null }> => {
    if (o.maxNewTickers !== null && o.maxNewTickers !== undefined && priceRequestNeeded(db, ticker, today) && !inMonth(db, provider.name, ticker, o.now)) {
      if (newTickers >= o.maxNewTickers) return { stop: "reserve" };
      newTickers++;
    }
    try {
      await ensureBars(db, provider, ticker, today, { onCall: () => report.calls++ });
      return { error: null };
    } catch (e) {
      return { error: e instanceof PriceProviderError ? e : new PriceProviderError("unavailable", errorClass(e)) };
    }
  };

  const b = await fetchBars(bench);
  if ("stop" in b) return finish(b.stop, work[0].ticker);
  if (b.error) {
    log(`benchmark ${bench} unavailable (${b.error.kind}): nothing computed`);
    return finish(b.error.kind === "rate_limited" ? "guard" : "spy", work[0].ticker);
  }
  const benchBars = getBars(db, bench);

  for (let i = 0; i < work.length; i++) {
    const { ticker, signals } = work[i];
    if (Date.now() - started >= o.budgetMs) return finish("budget", ticker);
    const f = await fetchBars(ticker);
    if ("stop" in f) return finish(f.stop, ticker);
    report.tickers++;
    o.beat?.();
    const ids = signals.map((s) => s.signalId);
    const mark = (sql: string, ...args: unknown[]) => ids.forEach((id) => db.prepare(sql).run(...args, id));
    if (f.error) {
      const kind = f.error.kind;
      if (kind === "not_found") {
        // A provider 404 is final for this ticker; only --recompute reprocesses it.
        db.transaction(() => mark("UPDATE signal_return SET status = 'unavailable', reason = 'not_found', error = NULL, computed_at = ? WHERE status != 'ok' AND signal_id = ?", at))();
        continue;
      }
      mark("UPDATE signal_return SET error = ? WHERE status = 'pending' AND signal_id = ?", kind);
      log(`${ticker}: ${kind}`);
      if (kind === "rate_limited") return finish("guard", work[i + 1]?.ticker ?? null);
      continue;
    }
    // The bars come after a successful or already-done-today ensureBars (the computeReturns contract).
    const bars = getBars(db, ticker);
    db.transaction(() => {
      for (const s of signals) {
        const stored = rows.get(s.signalId) ?? new Map<number, StoredRow>();
        const hs = horizonsToCompute(stored, o.horizons, o.recompute);
        if (hs.length === 0) continue;
        for (const r of computeReturns(bars, benchBars, s.chainFiledAt, hs, today)) writeResult(db, s.signalId, ticker, bench, r, at);
      }
    })();
  }
  return finish("done", null);
}

/** Take the run lock, fill, record the run. A job that finds the lock taken writes no row and returns `skippedLock`. */
export async function runFill(db: Database.Database, provider: PriceProvider, kind: RunKind, o: FillOptions): Promise<FillReport> {
  const id = takeRunLock(db, kind, o.now);
  if (id === null) return { tickers: 0, calls: 0, ok: 0, pending: 0, unavailable: 0, stopped: "done", resumeAfter: null, skippedLock: true };
  try {
    const report = await fillReturns(db, provider, { ...o, beat: () => beatRun(db, id, new Date()) });
    finishRun(db, id, new Date(), report, report.stopped);
    return report;
  } catch (e) {
    finishRun(db, id, new Date(), { tickers: 0, calls: 0, ...countStatuses(db) }, "done", errorClass(e));
    throw e;
  }
}

export interface FillPlan {
  signals: number;
  /** Stored rows by status, plus the pending rows a run would create. */
  rows: { ok: number; pending: number; unavailable: number };
  tickers: { ticker: string; signals: number; request: boolean; isNew: boolean }[];
  requests: number;
  newTickers: number;
  newTickerBudget: number | null;
  benchmarkRequest: boolean;
}

/** What a run would do, from the database alone: no network, no provider call, nothing written, no lock. */
export function planFill(db: Database.Database, provider: PriceProvider | null, o: Pick<FillOptions, "now" | "horizons" | "benchmark" | "limit" | "onlyTicker" | "recompute" | "maxNewTickers">): FillPlan {
  const today = etDay(o.now);
  const bench = normalizeTicker(o.benchmark, "") ?? "SPY";
  const only = o.onlyTicker ? (normalizeTicker(o.onlyTicker, "") ?? undefined) : undefined;
  const candidates = loadReturnCandidates(db, today);
  const rows = storedRows(db);
  const rowCounts = countStatuses(db);
  let pendingNew = 0;
  for (const c of candidates) {
    if (c.eligibility.kind === "none") continue;
    for (const h of o.horizons) {
      if (rows.get(c.signalId)?.has(h)) continue;
      if (c.eligibility.kind === "pending") pendingNew++;
      else rowCounts.unavailable++;
    }
  }
  rowCounts.pending += pendingNew;
  let work = tickersToProcess(candidates, rows, { horizons: o.horizons, recompute: o.recompute, onlyTicker: only }, today);
  if (o.limit !== undefined) work = work.slice(0, o.limit);
  const name = provider?.name ?? "";
  const mk = (ticker: string, signals: number) => ({ ticker, signals, request: priceRequestNeeded(db, ticker, today), isNew: priceRequestNeeded(db, ticker, today) && !inMonth(db, name, ticker, o.now) });
  const tickers = work.map((w) => mk(w.ticker, w.signals.length));
  const benchRequest = work.length > 0 && mk(bench, 0);
  return {
    signals: candidates.filter((c) => c.eligibility.kind === "pending").length,
    rows: rowCounts,
    tickers,
    requests: tickers.filter((t) => t.request).length + (benchRequest && benchRequest.request ? 1 : 0),
    newTickers: tickers.filter((t) => t.isNew).length + (benchRequest && benchRequest.isNew ? 1 : 0),
    newTickerBudget: provider ? defaultNewTickerBudget(db, provider, o.now, o.maxNewTickers ?? undefined) : null,
    benchmarkRequest: !!benchRequest && benchRequest.request,
  };
}

export function formatPlan(p: FillPlan): string[] {
  const out = [
    `${p.signals} eligible signals; rows: ${p.rows.ok} ok, ${p.rows.pending} pending, ${p.rows.unavailable} unavailable`,
    `${p.tickers.length} tickers due, ${p.requests} provider requests (benchmark ${p.benchmarkRequest ? "1" : "0"}), ${p.newTickers} new unique tickers this month`,
  ];
  if (p.newTickerBudget !== null) out.push(`new-ticker budget: ${p.newTickerBudget}${p.newTickers > p.newTickerBudget ? " (the run would stop at the reserve)" : ""}`);
  for (const t of p.tickers) out.push(`  ${t.ticker}: ${t.signals} signal${t.signals === 1 ? "" : "s"}${t.request ? ", request" : ", cached"}${t.isNew ? ", new this month" : ""}`);
  out.push("dry run: no request was made");
  return out;
}

export function formatReport(r: FillReport, nextHint = "npm run fill:returns"): string[] {
  if (r.skippedLock) return ["a returns run is in progress; nothing done"];
  const out = [`${r.tickers} tickers processed, ${r.calls} provider requests; rows: ${r.ok} ok, ${r.pending} pending, ${r.unavailable} unavailable`];
  if (r.stopped !== "done") out.push(`stopped: ${r.stopped}${r.resumeAfter ? ` before ${r.resumeAfter}; run again (${nextHint}) to resume` : ""}`);
  return out;
}
