import type Database from "better-sqlite3";
import { formatEt } from "../format.ts";

/** An open run is stale (crashed) when its heartbeat is older than this. */
export const RUN_STALE_MS = 15 * 60_000;

export type RunKind = "job" | "script";
export type StopReason = "done" | "budget" | "guard" | "reserve" | "spy";

export interface RunCounts {
  tickers: number;
  calls: number;
  ok: number;
  pending: number;
  unavailable: number;
}

/**
 * Take the returns run lock: insert an open `returns_run` row unless another open row has a fresh heartbeat.
 * Stale open rows (heartbeat older than 15 minutes, not started_at, so a long script run that keeps beating still
 * blocks) are closed as `stale` first. Returns the run id, or null when someone else is running (nothing is written).
 */
export function takeRunLock(db: Database.Database, kind: RunKind, now: Date): number | null {
  const at = now.toISOString();
  const stale = new Date(now.getTime() - RUN_STALE_MS).toISOString();
  return db.transaction(() => {
    db.prepare("UPDATE returns_run SET finished_at = ?, error = 'stale' WHERE finished_at IS NULL AND heartbeat_at < ?").run(at, stale);
    if (db.prepare("SELECT 1 FROM returns_run WHERE finished_at IS NULL").pluck().get()) return null;
    return Number(db.prepare("INSERT INTO returns_run (kind, started_at, heartbeat_at) VALUES (?, ?, ?)").run(kind, at, at).lastInsertRowid);
  })();
}

/** Called after each ticker, so a long run keeps its lock. */
export function beatRun(db: Database.Database, id: number, now: Date): void {
  db.prepare("UPDATE returns_run SET heartbeat_at = ? WHERE id = ? AND finished_at IS NULL").run(now.toISOString(), id);
}

export function finishRun(db: Database.Database, id: number, now: Date, c: RunCounts, stopped: StopReason, error: string | null = null): void {
  db.prepare("UPDATE returns_run SET finished_at = ?, heartbeat_at = ?, tickers = ?, calls = ?, ok = ?, pending = ?, unavailable = ?, stopped = ?, error = ? WHERE id = ?")
    .run(now.toISOString(), now.toISOString(), c.tickers, c.calls, c.ok, c.pending, c.unavailable, stopped, error, id);
}

/** A finished, non-stale job run that started on this Eastern day. Script runs, open rows and stale or crashed rows never count. */
export function jobRanOnEtDay(db: Database.Database, etDay: string): boolean {
  const rows = db
    .prepare("SELECT started_at FROM returns_run WHERE kind = 'job' AND finished_at IS NOT NULL AND stopped IS NOT NULL AND error IS NULL ORDER BY id DESC LIMIT 10")
    .pluck()
    .all() as string[];
  return rows.some((s) => formatEt(s).slice(0, 10) === etDay);
}
