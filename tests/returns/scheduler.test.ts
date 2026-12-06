import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openDb } from "@/lib/db";
import { beatRun, finishRun, takeRunLock } from "@/lib/returns/run-lock";
import { returnsDue } from "@/lib/returns/schedule";
import { Scheduler } from "@/lib/scheduler";
import { SecClient } from "@/lib/sec/client";

const counts = { tickers: 0, calls: 0, ok: 0, pending: 0, unavailable: 0 };
/** Friday 2026-12-04, 04:55 ET. */
const AT_0455 = "2026-12-04T09:55:00Z";
const AT_0530 = "2026-12-04T10:30:00Z";

beforeEach(() => vi.useFakeTimers({ now: new Date(AT_0455) }));
afterEach(() => vi.useRealTimers());

function make() {
  const db = openDb(":memory:");
  db.prepare("INSERT INTO ticker_map VALUES ('1', 'X', 'x', '2099-01-01T00:00:00Z')").run();
  const runReturns = vi.fn(async () => {
    const id = takeRunLock(db, "job", new Date());
    if (id === null) return undefined;
    finishRun(db, id, new Date(), counts, "done");
    return "returns: ok";
  });
  const logs: string[] = [];
  const s = new Scheduler({
    db, client: new SecClient({ userAgent: "SignalPrismTest test@example.invalid" }), urls: { dataUrl: "http://127.0.0.1:1", archivesUrl: "http://127.0.0.1:1" },
    owner: "a", log: (m) => logs.push(m), runReturns,
  });
  return { db, s, runReturns, logs };
}

const MIN = 60_000;

describe("daily returns run", () => {
  it("a poll tick never calls it", async () => {
    vi.setSystemTime(new Date("2026-12-04T12:00:00Z")); // 07:00 ET, well past 05:30
    const { s, runReturns } = make();
    await s.tick();
    expect(runReturns).not.toHaveBeenCalled();
    s.stop();
  });

  it("does nothing before 05:30 ET, then runs once from the heartbeat, only for the lock holder", async () => {
    const { s, runReturns, logs } = make();
    expect(await s.runReturnsIfDue()).toBe(false); // not the lock holder yet
    s.start();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(runReturns).not.toHaveBeenCalled(); // 04:56 ET
    vi.setSystemTime(new Date(AT_0530));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(runReturns).toHaveBeenCalledTimes(1);
    expect(logs).toContain("returns: ok");
    await vi.advanceTimersByTimeAsync(5 * MIN);
    expect(runReturns).toHaveBeenCalledTimes(1); // a finished job row exists for today
    s.stop();
  });

  it("a restart after the run finished does not repeat it; a restart before it catches up", async () => {
    vi.setSystemTime(new Date("2026-12-04T15:00:00Z"));
    const first = make();
    first.s.start();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(first.runReturns).toHaveBeenCalledTimes(1);
    first.s.stop();
    const second = new Scheduler({ db: first.db, client: new SecClient({ userAgent: "x test@example.invalid" }), urls: { dataUrl: "", archivesUrl: "" }, owner: "b", log: () => {}, runReturns: first.runReturns });
    second.start();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(first.runReturns).toHaveBeenCalledTimes(1);
    second.stop();
  });

  it("a script run at 05:00 ET does not stop the 05:30 job, which retries after the script finishes", async () => {
    vi.setSystemTime(new Date("2026-12-04T10:00:00Z")); // 05:00 ET
    const { db, s, runReturns } = make();
    const script = takeRunLock(db, "script", new Date())!;
    s.start();
    await vi.advanceTimersByTimeAsync(0);
    vi.setSystemTime(new Date(AT_0530));
    beatRun(db, script, new Date()); // the script has been running and beating the whole time
    expect(returnsDue(db, new Date())).toBe(true); // the script's row is not "today's run"
    await vi.advanceTimersByTimeAsync(30_000);
    expect(runReturns).toHaveBeenCalled(); // tried, found the lock taken
    expect(db.prepare("SELECT count(*) FROM returns_run WHERE kind = 'job'").pluck().get()).toBe(0); // and wrote no row
    finishRun(db, script, new Date(), counts, "done");
    runReturns.mockClear();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(runReturns).toHaveBeenCalledTimes(1);
    expect(db.prepare("SELECT count(*) FROM returns_run WHERE kind = 'job' AND finished_at IS NOT NULL").pluck().get()).toBe(1);
    s.stop();
  });

  it("a failure is logged as an error class and does not end the chain", async () => {
    vi.setSystemTime(new Date(AT_0530));
    const { s, runReturns, logs } = make();
    runReturns.mockRejectedValueOnce(new TypeError("secret detail"));
    s.start();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(logs.some((l) => l === "returns failed: TypeError")).toBe(true);
    expect(logs.join("\n")).not.toContain("secret detail");
    await vi.advanceTimersByTimeAsync(30_000);
    expect(runReturns).toHaveBeenCalledTimes(2);
    s.stop();
  });
});
