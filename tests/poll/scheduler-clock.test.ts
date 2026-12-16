import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "@/lib/config";
import { openDb, migrate } from "@/lib/db";
import { catchUpGapHours, nextDelayMs, nextDueAt, nextPollDue } from "@/lib/poll/due";
import { getPollStatus } from "@/lib/poll/poll-all";
import { recentPollRuns } from "@/lib/queries/status";
import { Scheduler, installSignalHandlers, startScheduler } from "@/lib/scheduler";
import { SecClient } from "@/lib/sec/client";

const MIN = 60_000;
const HOUR = 60 * MIN;
/** Thursday 2026-11-26, 10:00 ET (15:00Z). */
const START = "2026-11-26T15:00:00Z";

beforeEach(() => vi.useFakeTimers({ now: new Date(START) }));
afterEach(() => vi.useRealTimers());

function make(db = openDb(":memory:"), owner = "a", extra: Partial<ConstructorParameters<typeof Scheduler>[0]> = {}) {
  db.prepare("INSERT OR REPLACE INTO ticker_map VALUES ('1', 'X', 'x', '2099-01-01T00:00:00Z')").run();
  const logs: string[] = [];
  const startup: string[] = [];
  const s = new Scheduler({
    db, client: new SecClient({ userAgent: "SignalPrismTest test@example.invalid" }),
    urls: { dataUrl: "http://127.0.0.1:1", archivesUrl: "http://127.0.0.1:1" },
    owner, log: (m) => logs.push(m), logStartup: (m) => startup.push(m), ...extra,
  });
  const runs = () => db.prepare("SELECT count(*) FROM poll_run").pluck().get() as number;
  return { db, s, logs, startup, runs };
}

const et = (iso: string) => new Date(iso);

describe("nextDueAt", () => {
  it("is 30 minutes after the last start on a weekday inside the window, 3 hours on a weekend", () => {
    expect(nextDueAt(et("2026-11-25T17:00:00Z"), et("2026-11-25T17:05:00Z")).toISOString()).toBe("2026-11-25T17:30:00.000Z");
    expect(nextDueAt(et("2026-11-28T17:00:00Z"), et("2026-11-28T17:05:00Z")).toISOString()).toBe("2026-11-28T20:00:00.000Z");
  });

  it("no history means due now", () => {
    const now = et(START);
    expect(nextDueAt(null, now).getTime()).toBe(now.getTime());
  });

  it("clamps at the window edges: 22:20 ET stays in the 30 minute cadence, 22:31 ET waits 3 h, 04:30 ET waits for 06:00", () => {
    expect(nextDueAt(et("2026-11-26T03:20:00Z"), et("2026-11-26T03:21:00Z")).toISOString()).toBe("2026-11-26T03:50:00.000Z"); // 22:50 ET
    expect(nextDueAt(et("2026-11-26T03:31:00Z"), et("2026-11-26T03:32:00Z")).toISOString()).toBe("2026-11-26T06:31:00.000Z"); // 01:31 ET
    expect(nextDueAt(et("2026-11-26T09:30:00Z"), et("2026-11-26T09:31:00Z")).toISOString()).toBe("2026-11-26T11:00:00.000Z"); // 06:00 ET
  });

  it("is never earlier than a stored pause", () => {
    const last = et("2026-11-25T17:00:00Z");
    const until = et("2026-11-25T20:00:00Z");
    expect(nextDueAt(last, et("2026-11-25T17:05:00Z"), until)).toEqual(until);
    expect(nextDueAt(last, et("2026-11-25T17:05:00Z"), et("2026-11-25T17:10:00Z")).toISOString()).toBe("2026-11-25T17:30:00.000Z");
  });

  it("follows New York time across the DST changes (2026-03-08 and 2026-11-01)", () => {
    // Monday after spring forward: 04:30 EDT is 08:30Z; 06:00 EDT is 10:00Z.
    expect(nextDueAt(et("2026-03-09T08:30:00Z"), et("2026-03-09T08:31:00Z")).toISOString()).toBe("2026-03-09T10:00:00.000Z");
    // The Friday before it is still EST: 04:30 EST is 09:30Z, 06:00 EST is 11:00Z.
    expect(nextDueAt(et("2026-03-06T09:30:00Z"), et("2026-03-06T09:31:00Z")).toISOString()).toBe("2026-03-06T11:00:00.000Z");
    // Monday after fall back: 04:30 EST is 09:30Z, 06:00 EST is 11:00Z; the Friday before is EDT (08:30Z -> 10:00Z).
    expect(nextDueAt(et("2026-11-02T09:30:00Z"), et("2026-11-02T09:31:00Z")).toISOString()).toBe("2026-11-02T11:00:00.000Z");
    expect(nextDueAt(et("2026-10-30T08:30:00Z"), et("2026-10-30T08:31:00Z")).toISOString()).toBe("2026-10-30T10:00:00.000Z");
    // Sunday 11-01 across the repeated hour: 3 h of real time.
    expect(nextDelayMs(et("2026-11-01T05:30:00Z"))).toBe(3 * HOUR);
    // The whole day of the change is a weekend.
    expect(nextDelayMs(et("2026-03-08T12:00:00Z"))).toBe(3 * HOUR);
  });
});

describe("the wall-clock tick", () => {
  it("a 12 hour gap (sleep) is exactly one catch-up poll, then back to the schedule", async () => {
    const { s, runs } = make();
    s.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(runs()).toBe(1);
    vi.setSystemTime(new Date(Date.parse(START) + 12 * HOUR)); // timers do not fire while asleep
    await vi.advanceTimersByTimeAsync(MIN);
    expect(runs()).toBe(2);
    await vi.advanceTimersByTimeAsync(10 * MIN);
    expect(runs()).toBe(2);
    await vi.advanceTimersByTimeAsync(20 * MIN);
    expect(runs()).toBe(3);
    s.stop();
  });

  it("re-claims its own stale lock on the first tick after waking, so heartbeat_at is fresh and poll:now works", async () => {
    const { db, s, runs } = make();
    s.start();
    await vi.advanceTimersByTimeAsync(0);
    vi.setSystemTime(new Date(Date.parse(START) + 5 * MIN)); // asleep: heartbeat is now older than the 2 minute limit
    db.prepare("UPDATE scheduler_lock SET poll_requested_at = ? WHERE id = 1").run(new Date().toISOString());
    await vi.advanceTimersByTimeAsync(MIN);
    expect(db.prepare("SELECT owner FROM scheduler_lock").pluck().get()).toBe("a");
    expect(Date.parse(db.prepare("SELECT heartbeat_at FROM scheduler_lock").pluck().get() as string)).toBeGreaterThan(Date.parse(START) + 5 * MIN);
    expect(runs()).toBe(2);
    s.stop();
  });

  it("a restart in the middle of an interval keeps the original due time", async () => {
    const first = make();
    first.s.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(first.runs()).toBe(1);
    first.s.stop();
    await vi.advanceTimersByTimeAsync(10 * MIN);
    const second = make(first.db, "b");
    second.s.start();
    await vi.advanceTimersByTimeAsync(MIN);
    expect(second.runs()).toBe(1); // 11 minutes in: not due
    await vi.advanceTimersByTimeAsync(18 * MIN);
    expect(second.runs()).toBe(1);
    await vi.advanceTimersByTimeAsync(2 * MIN); // 31 minutes after the first start
    expect(second.runs()).toBe(2);
    second.s.stop();
  });

  it("does not poll before a stored pause ends", async () => {
    const { db, s, runs } = make();
    const until = new Date(Date.parse(START) + 3 * HOUR).toISOString();
    db.prepare("INSERT INTO poll_run (started_at, finished_at, errors, backoff_until) VALUES (?, ?, 1, ?)").run(START, START, until);
    expect(nextPollDue(db, new Date(START)).toISOString()).toBe(until);
    s.start();
    await vi.advanceTimersByTimeAsync(2 * HOUR);
    expect(runs()).toBe(1);
    await vi.advanceTimersByTimeAsync(HOUR + 2 * MIN);
    expect(runs()).toBe(2);
    s.stop();
  });

  it("a failure before any run row exists waits one interval, not one tick", async () => {
    const { db, s, runs } = make();
    db.prepare("DELETE FROM ticker_map").run(); // stale map: the refresh fails against the dead URL
    s.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(runs()).toBe(0);
    const failed = vi.spyOn(s, "tick");
    await vi.advanceTimersByTimeAsync(20 * MIN);
    expect(failed).not.toHaveBeenCalled();
    s.stop();
  });

  it("the returns job catches up once after a long gap", async () => {
    vi.setSystemTime(new Date("2026-12-04T09:55:00Z")); // 04:55 ET, before 05:30
    const runReturns = vi.fn(async () => "returns: ok");
    const { db, s } = make(openDb(":memory:"), "a", { runReturns });
    s.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(runReturns).not.toHaveBeenCalled();
    vi.setSystemTime(new Date("2026-12-04T20:00:00Z")); // asleep past 05:30
    await vi.advanceTimersByTimeAsync(MIN);
    expect(runReturns).toHaveBeenCalledTimes(1);
    expect(db).toBeDefined();
    s.stop();
  });
});

describe("single start", () => {
  const env = { SEC_USER_AGENT: "T t@example.invalid", SEC_DATA_URL: "http://127.0.0.1:1", SEC_ARCHIVES_URL: "http://127.0.0.1:1", DATA_MODE: "live" };

  it("a second startScheduler returns the same instance and writes nothing", async () => {
    const db = openDb(":memory:");
    db.prepare("INSERT INTO ticker_map VALUES ('1', 'X', 'x', '2099-01-01T00:00:00Z')").run();
    const config = loadConfig(env);
    const first = startScheduler(db, config);
    await vi.advanceTimersByTimeAsync(0);
    const rows = db.prepare("SELECT count(*) FROM poll_run").pluck().get();
    expect(rows).toBe(1);
    expect(startScheduler(db, config)).toBe(first);
    await vi.advanceTimersByTimeAsync(0);
    expect(db.prepare("SELECT count(*) FROM poll_run").pluck().get()).toBe(1);
    first!.stop();
  });
});

describe("interrupted runs", () => {
  it("SIGTERM during a poll marks the open row interrupted, logs it, and releases the lock", async () => {
    const proc = Object.assign(new EventEmitter(), { pid: 1, kill: vi.fn() });
    let inside: { interrupted: number; finished: string | null } | undefined;
    const enrich = {
      pollBudgetMs: 0,
      sweep: () => {
        proc.emit("SIGTERM"); // the signal arrives while the run row is open
        inside = db.prepare("SELECT interrupted, finished_at AS finished FROM poll_run").get() as typeof inside;
      },
    };
    const m = make(undefined, "a", { pollOptions: { enrich: enrich as never } });
    const db = m.db;
    const sched = m.s;
    installSignalHandlers(sched, proc);
    await sched.tick();
    expect(inside?.interrupted).toBe(1);
    expect(inside?.finished).not.toBeNull();
    expect(m.logs).toContain("stopping (SIGTERM), poll_run 1 marked interrupted");
    expect(proc.kill).toHaveBeenCalledWith(1, "SIGTERM");
    expect(db.prepare("SELECT owner FROM scheduler_lock").pluck().get()).toBeNull();
  });

  it("SIGTERM with no poll running marks nothing", () => {
    const proc = Object.assign(new EventEmitter(), { pid: 1, kill: vi.fn() });
    const { db, s, logs } = make();
    installSignalHandlers(s, proc);
    proc.emit("SIGINT");
    expect(logs.some((l) => l.includes("marked interrupted"))).toBe(false);
    expect(db.prepare("SELECT count(*) FROM poll_run").pluck().get()).toBe(0);
  });

  it("a new process that takes the lock closes orphaned open rows, and an interrupted row does not delay the next poll", async () => {
    const db = openDb(":memory:");
    db.prepare("INSERT INTO poll_run (started_at) VALUES (?)").run(new Date(Date.parse(START) - 3 * MIN).toISOString());
    const { s, startup, runs } = make(db, "b");
    s.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(startup).toEqual(["closed 1 orphaned poll_run row"]);
    const row = db.prepare("SELECT interrupted, finished_at FROM poll_run ORDER BY id LIMIT 1").get() as { interrupted: number; finished_at: string | null };
    expect(row.interrupted).toBe(1);
    expect(row.finished_at).not.toBeNull();
    expect(runs()).toBe(2); // the orphan, then an immediate poll: 3 minutes in, but the orphan did not count
    s.stop();
  });

  it("status ignores interrupted rows and shows them as interrupted", () => {
    const db = openDb(":memory:");
    const t = (min: number) => new Date(Date.parse(START) - min * MIN).toISOString();
    db.prepare("INSERT INTO poll_run (started_at, finished_at, requests, errors) VALUES (?, ?, 20, 0)").run(t(60), t(59));
    db.prepare("INSERT INTO poll_run (started_at, finished_at, interrupted) VALUES (?, ?, 1)").run(t(5), t(5));
    const st = getPollStatus(db, new Date(START));
    expect(st.lastRun?.started_at).toBe(t(60));
    expect(st.lastSuccessAt).toBe(t(59));
    expect(recentPollRuns(db)[0]?.interrupted).toBe(true);
  });

  it("migration 0028 closes runs left open before it", () => {
    const db = openDb(":memory:");
    db.exec("ALTER TABLE poll_run DROP COLUMN interrupted");
    db.prepare("DELETE FROM schema_migrations WHERE name = '0028_poll_run_interrupted.sql'").run();
    db.prepare("INSERT INTO poll_run (started_at) VALUES ('2026-12-13T14:23:00Z')").run();
    db.prepare("INSERT INTO poll_run (started_at, finished_at) VALUES ('2026-12-13T14:23:07Z', '2026-12-13T14:23:50Z')").run();
    migrate(db);
    const rows = db.prepare("SELECT interrupted, finished_at FROM poll_run ORDER BY id").all();
    expect(rows).toEqual([
      { interrupted: 1, finished_at: "2026-12-13T14:23:00Z" },
      { interrupted: 0, finished_at: "2026-12-13T14:23:50Z" },
    ]);
  });
});

describe("caught up after a gap", () => {
  it("is shown only when the last two polls are more than two intervals apart", () => {
    const db = openDb(":memory:");
    const at = (iso: string) => db.prepare("INSERT INTO poll_run (started_at, finished_at) VALUES (?, ?)").run(iso, iso);
    at("2026-11-26T10:00:00Z");
    at("2026-11-26T10:30:00Z");
    expect(catchUpGapHours(db)).toBeNull();
    at("2026-11-26T22:30:00Z");
    expect(catchUpGapHours(db)).toBe(12);
  });
});
