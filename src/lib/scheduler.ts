import type Database from "better-sqlite3";
import type { Config } from "./config.ts";
import { formatEt } from "./format.ts";
import { nextDelayMs, nextDueAt, nextPollDue } from "./poll/due.ts";
import { buildEnricher } from "./enrich/providers.ts";
import { resolveExclusions } from "./investors/seed.ts";
import { pollAll } from "./poll/poll-all.ts";
import type { PollOptions, SecUrls } from "./poll/poll-company.ts";
import { releaseSending } from "./notify/deliver.ts";
import { defaultNewTickerBudget, formatReport as formatReturnsReport, runFill } from "./returns/fill.ts";
import { returnsDue } from "./returns/schedule.ts";
import { refreshAllF13 } from "./investors/f13-changes.ts";
import { evaluateAllF13Statuses, f13StatusesDue } from "./investors/f13-status.ts";
import { buildPriceProvider } from "./enrich/providers.ts";
import { runRetentionIfDue } from "./retention.ts";
import { deliverOnce } from "./notify/runtime.ts";
import { SecClient, SecPaused } from "./sec/client.ts";
import { getSecClient } from "./sec/shared-client.ts";
import { refreshTickerMap, tickerMapStale } from "./sec/ticker-map.ts";

const MINUTE_MS = 60_000;
const STALE_LOCK_MS = 2 * MINUTE_MS;
/** One wall-clock pass a minute: refresh the lock, decide from the stored history whether a poll is due, deliver, run the returns job. */
const TICK_MS = MINUTE_MS;

export { nextDelayMs, nextDueAt };

export interface SchedulerDeps {
  db: Database.Database;
  client: SecClient;
  urls: SecUrls;
  owner?: string;
  now?: () => Date;
  log?: (msg: string) => void;
  /** Lines logged with the `[startup]` tag (orphaned poll_run rows); defaults to console.log. */
  logStartup?: (msg: string) => void;
  pollOptions?: PollOptions;
  /** Send held notifications. Called only while this process holds the lock: after each poll and on each tick. */
  deliver?: () => Promise<unknown>;
  /** Runs when this process takes the lock (put 'sending' rows back to 'held'). */
  onClaim?: () => void;
  /** Weekly housekeeping, called after each poll while holding the lock; returns a line to log, or nothing. */
  maintain?: (now: Date) => string | void;
  /**
   * The daily returns fill (05:30 ET). Called from the tick only, never from a poll tick, only while this process
   * holds the lock and only when due (`returnsDue`). May return a line to log.
   */
  runReturns?: (now: Date) => Promise<string | void>;
  /**
   * The daily 13F status evaluation (B4): a period becomes `filer_missing` on the right day without a new filing. Called from
   * the tick only (`pulse`), never from a poll, only while this process holds the lock and only when due (`f13StatusesDue`:
   * some period was not evaluated on this Eastern day). Sends nothing. May return a line to log (counts only).
   */
  runF13Statuses?: (now: Date) => string | void;
}

export type TickResult = "ran" | "skipped_running" | "not_owner" | "paused";

/**
 * Polls only while it holds the `scheduler_lock` row, never two runs at once. One wall-clock tick a minute re-claims
 * the lock, asks the database whether a poll is due (`nextPollDue`: the last real poll's start + its delay, never before
 * a stored SEC pause) and runs at most one poll, however long the process or the machine was asleep.
 */
export class Scheduler {
  private running = false;
  private stopped = false;
  /** Null until the first claim attempt, so the first outcome is always logged. */
  private held: boolean | null = null;
  private timer?: NodeJS.Timeout;
  private returnsRunning = false;
  private f13Running = false;
  /** Epoch ms before which the clock does not start another poll after a failed one; `poll:now` ignores it. */
  private retryAfter = 0;
  private owner: string;
  private now: () => Date;
  private log: (msg: string) => void;

  private d: SchedulerDeps;

  constructor(d: SchedulerDeps) {
    this.d = d;
    this.owner = d.owner ?? `${process.pid}-${crypto.randomUUID()}`;
    this.now = d.now ?? (() => new Date());
    this.log = d.log ?? ((m) => console.log(`[scheduler] ${m}`));
  }

  /** Take or keep the lock row: free, already ours, or its heartbeat is stale. */
  claim(): boolean {
    const t = this.now();
    const stale = new Date(t.getTime() - STALE_LOCK_MS).toISOString();
    return (
      this.d.db
        .prepare(
          `UPDATE scheduler_lock SET owner = ?, heartbeat_at = ?
           WHERE id = 1 AND (owner IS NULL OR owner = ? OR heartbeat_at < ?)`,
        )
        .run(this.owner, t.toISOString(), this.owner, stale).changes === 1
    );
  }

  /** Claim and log the change of state (claimed / waiting) once, not on every attempt. */
  private acquire(): boolean {
    const got = this.claim();
    if (got !== this.held) {
      this.held = got;
      if (got) {
        this.d.onClaim?.();
        this.closeOrphans();
      }
      this.log(got ? "lock claimed" : "waiting for lock");
    }
    return got;
  }

  /** True while this process holds the scheduler lock. */
  get holdsLock(): boolean {
    return this.held === true;
  }

  /** One delivery pass, only for the lock holder; a failure is logged and never ends the chain. */
  private async runDelivery(): Promise<void> {
    if (!this.held || !this.d.deliver) return;
    try {
      await this.d.deliver();
    } catch (e) {
      this.log(`delivery failed: ${(e as Error).name}`);
    }
  }

  async tick(): Promise<TickResult> {
    if (this.running) {
      this.log("tick skipped: a poll is still running");
      return "skipped_running";
    }
    if (!this.acquire()) return "not_owner";
    this.running = true;
    try {
      const now = this.now();
      if (tickerMapStale(this.d.db, now)) {
        await refreshTickerMap(this.d.db, this.d.client, this.d.urls.archivesUrl, now);
        // An exclusion that did not resolve before may resolve against the fresh map.
        resolveExclusions(this.d.db, now);
      }
      const r = await pollAll(this.d.db, this.d.client, this.d.urls, now, this.d.pollOptions);
      if (r === "paused") {
        this.log("tick skipped: SEC polling is paused");
        return "paused";
      }
      this.log(`poll done: ${r.filingsNew} new filings, ${r.signalsNew} new signals, ${r.errors} errors; next due ${formatEt(this.dueAt().toISOString())}`);
      return "ran";
    } catch (e) {
      if (e instanceof SecPaused) this.persistPause(e.until);
      // A failure before any poll_run row exists (the ticker map) leaves the due time in the past: wait one interval, not one tick.
      this.retryAfter = this.now().getTime() + nextDelayMs(this.now());
      this.log(`poll failed: ${(e as Error).name}`);
      return "ran";
    } finally {
      await this.runDelivery();
      this.runMaintenance();
      this.running = false;
    }
  }

  private runMaintenance(): void {
    if (!this.held || !this.d.maintain) return;
    try {
      const line = this.d.maintain(this.now());
      if (line) this.log(line);
    } catch (e) {
      this.log(`maintenance failed: ${(e as Error).name}`);
    }
  }

  /** A pause that hit outside a company poll (the ticker map) is stored like any other; the next poll is due no earlier than its end. */
  private persistPause(until: number): void {
    const t = this.now().toISOString();
    this.d.db
      .prepare("INSERT INTO poll_run (started_at, finished_at, errors, backoff_until) VALUES (?, ?, 1, ?)")
      .run(t, t, new Date(until).toISOString());
  }

  start(): void {
    this.log("started");
    this.timer = setInterval(() => void this.pulse(), TICK_MS).unref();
    void this.pulse();
  }

  /** Poll rows still open when this process takes the lock belong to a process that is gone: close them as interrupted. */
  private closeOrphans(): void {
    if (this.running) return;
    const n = this.d.db
      .prepare("UPDATE poll_run SET interrupted = 1, finished_at = ? WHERE finished_at IS NULL")
      .run(this.now().toISOString()).changes;
    if (n > 0) (this.d.logStartup ?? ((m) => console.log(`[startup] ${m}`)))(`closed ${n} orphaned poll_run row${n === 1 ? "" : "s"}`);
  }

  /**
   * Every minute: keep the lock fresh (a long poll or a night asleep cannot make it stale for long), notice a lost lock,
   * and poll once when one was asked for (`poll:now`) or is due by the wall clock. A failure never ends the chain.
   */
  private async pulse(): Promise<void> {
    try {
      if (!this.acquire()) return;
      let polled = false;
      if (!this.running) {
        const requested = this.takePollRequest();
        if (requested) this.log("poll requested");
        if (requested || this.pollDue()) polled = (await this.tick()) !== "skipped_running";
      }
      // Quiet hours end and digests fall due between polls, so delivery also runs on the tick (a poll delivers by itself).
      if (!polled) void this.runDelivery();
      void this.runReturnsIfDue();
      this.runF13StatusesIfDue();
    } catch (e) {
      this.log(`tick failed: ${(e as Error).name}`);
    }
  }

  /** When the next poll is due, from the stored history. */
  dueAt(): Date {
    return nextPollDue(this.d.db, this.now());
  }

  private pollDue(): boolean {
    const t = this.now().getTime();
    return t >= this.retryAfter && this.dueAt().getTime() <= t;
  }

  /**
   * Run the daily returns fill when it is due. Separate from `tick()`: it never waits for or delays a poll, ingest,
   * enrichment or a push. Single-flight; a failure is logged as an error class only. Returns whether it ran.
   */
  async runReturnsIfDue(): Promise<boolean> {
    if (!this.held || !this.d.runReturns || this.returnsRunning) return false;
    const now = this.now();
    if (!returnsDue(this.d.db, now)) return false;
    this.returnsRunning = true;
    try {
      const line = await this.d.runReturns(now);
      if (line) this.log(line);
      return true;
    } catch (e) {
      this.log(`returns failed: ${(e as Error).name}`);
      return false;
    } finally {
      this.returnsRunning = false;
    }
  }

  /** Run the daily 13F status evaluation when due. Single-flight, lock-holder only, never part of a poll. Returns whether it ran. */
  runF13StatusesIfDue(): boolean {
    if (!this.held || !this.d.runF13Statuses || this.f13Running) return false;
    const now = this.now();
    if (!f13StatusesDue(this.d.db, now)) return false;
    this.f13Running = true;
    try {
      const line = this.d.runF13Statuses(now);
      if (line) this.log(line);
      return true;
    } catch (e) {
      this.log(`13F statuses failed: ${(e as Error).name}`);
      return false;
    } finally {
      this.f13Running = false;
    }
  }

  private takePollRequest(): boolean {
    return (
      this.d.db
        .prepare("UPDATE scheduler_lock SET poll_requested_at = NULL WHERE id = 1 AND poll_requested_at IS NOT NULL")
        .run().changes === 1
    );
  }

  /** SIGTERM/SIGINT: a poll still running is marked interrupted (its row would otherwise stay open), then the lock is released. */
  stopForSignal(signal: NodeJS.Signals): void {
    if (this.running) {
      const rows = this.d.db
        .prepare("UPDATE poll_run SET interrupted = 1, finished_at = ? WHERE finished_at IS NULL RETURNING id")
        .pluck()
        .all(this.now().toISOString()) as number[];
      for (const id of rows) this.log(`stopping (${signal}), poll_run ${id} marked interrupted`);
    }
    this.stop();
  }

  stop(): void {
    this.stopped = true;
    this.held = false;
    if (g.__signalprismScheduler === this) g.__signalprismScheduler = undefined;
    clearInterval(this.timer);
    this.d.db.prepare("UPDATE scheduler_lock SET owner = NULL WHERE id = 1 AND owner = ?").run(this.owner);
  }
}

interface SignalSource {
  pid: number;
  once(signal: NodeJS.Signals, listener: () => void): unknown;
  kill(pid: number, signal: NodeJS.Signals): unknown;
}

/** On SIGTERM or SIGINT release the lock row, then re-raise the signal so the process ends as before. */
export function installSignalHandlers(s: Scheduler, proc: SignalSource = process): void {
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    proc.once(signal, () => {
      s.stopForSignal(signal);
      proc.kill(proc.pid, signal);
    });
  }
}

/**
 * The daily 13F pass and the startup pass (both modes): re-evaluate every investor's period statuses against the clock, then
 * rebuild what depends on them (changes, current period). Recorded as `migration`, never a poll or a resolution, so no
 * summary can come from it. Counts only in the log line.
 */
export function runF13DailyStatuses(db: Database.Database, now: Date): string | undefined {
  const before = evaluateAllF13Statuses(db, now, "migration");
  if (before.periods === 0) return undefined;
  refreshAllF13(db, { via: "migration", now });
  const flags = db.prepare("SELECT count(*) FROM f13_filer_issue WHERE resolved_at IS NULL").pluck().get() as number;
  return `13F statuses: ${before.periods} periods, ${before.changed} changed, ${flags} open flags`;
}

const g = globalThis as { __signalprismScheduler?: Scheduler };

/** Start the poller once per process, in live mode only. Mock mode never touches the network. */
export function startScheduler(db: Database.Database, config: Config): Scheduler | undefined {
  if (config.DATA_MODE !== "live" || g.__signalprismScheduler) return g.__signalprismScheduler;
  const urls = { dataUrl: config.SEC_DATA_URL, archivesUrl: config.SEC_ARCHIVES_URL };
  const prices = buildPriceProvider(config, new Date(), db);
  if (!prices.provider && prices.note) console.log(`[returns] off: ${prices.note}`);
  const scheduler: Scheduler = new Scheduler({
    db,
    client: getSecClient(config),
    urls,
    pollOptions: {
      maxAgeDays: config.ALERT_MAX_AGE_DAYS,
      notify13f: { mock: config.DATA_MODE !== "live" },
      enrich: buildEnricher(db, config, getSecClient(config), urls.dataUrl) ?? undefined,
    },
    deliver: () => deliverOnce(db, config, () => scheduler.holdsLock),
    onClaim: () => releaseSending(db),
    runReturns: prices.provider
      ? async (now) => {
          const provider = prices.provider!;
          const report = await runFill(db, provider, "job", {
            now, horizons: config.RETURN_HORIZONS, benchmark: config.RETURN_BENCHMARK, budgetMs: config.RETURNS_JOB_BUDGET_MS,
            maxNewTickers: defaultNewTickerBudget(db, provider, now),
          });
          // A lock held by a script run writes no row, so the next tick tries again.
          return report.skippedLock ? undefined : `returns: ${formatReturnsReport(report).join("; ")}`;
        }
      : undefined,
    runF13Statuses: (now) => runF13DailyStatuses(db, now),
    maintain: (now) => {
      const r = runRetentionIfDue(db, config, now);
      if (r) return `retention: ${r.pollRuns} poll runs, ${r.notifications} notifications, ${r.fetchFailures} failed fetches, ${r.auditLines} audit lines, ${r.companies} companies removed`;
    },
  });
  g.__signalprismScheduler = scheduler;
  g.__signalprismScheduler.start();
  installSignalHandlers(g.__signalprismScheduler);
  return g.__signalprismScheduler;
}
