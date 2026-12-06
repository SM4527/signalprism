import { describe, expect, it } from "vitest";
import { beatRun, finishRun, jobRanOnEtDay, RUN_STALE_MS, takeRunLock } from "@/lib/returns/run-lock";
import { makeDb } from "./helpers";

const T0 = new Date("2026-12-04T10:30:00Z"); // 05:30 ET
const counts = { tickers: 0, calls: 0, ok: 0, pending: 0, unavailable: 0 };
const later = (ms: number) => new Date(T0.getTime() + ms);

describe("run lock", () => {
  it("one open run at a time; a refused run writes no row", () => {
    const db = makeDb();
    const a = takeRunLock(db, "script", T0);
    expect(a).not.toBeNull();
    expect(takeRunLock(db, "job", later(1000))).toBeNull();
    expect(db.prepare("SELECT count(*) FROM returns_run").pluck().get()).toBe(1);
  });

  it("a long script run with a fresh heartbeat still blocks the job", () => {
    const db = makeDb();
    const id = takeRunLock(db, "script", T0)!;
    for (let m = 5; m <= 60; m += 5) beatRun(db, id, later(m * 60_000)); // an hour of beating
    expect(takeRunLock(db, "job", later(61 * 60_000))).toBeNull();
  });

  it("is stale only when the heartbeat, not the start, is older than 15 minutes; stale rows are closed", () => {
    const db = makeDb();
    const id = takeRunLock(db, "script", T0)!;
    beatRun(db, id, later(40 * 60_000));
    expect(takeRunLock(db, "job", later(40 * 60_000 + RUN_STALE_MS - 1))).toBeNull();
    const job = takeRunLock(db, "job", later(40 * 60_000 + RUN_STALE_MS + 1));
    expect(job).not.toBeNull();
    expect(db.prepare("SELECT error, finished_at IS NOT NULL AS closed FROM returns_run WHERE id = ?").get(id)).toEqual({ error: "stale", closed: 1 });
  });

  it("is free again after a run finishes", () => {
    const db = makeDb();
    finishRun(db, takeRunLock(db, "job", T0)!, later(1000), counts, "done");
    expect(takeRunLock(db, "job", later(2000))).not.toBeNull();
  });
});

describe("today's job", () => {
  it("counts only a finished job row of today's Eastern day", () => {
    const db = makeDb();
    const id = takeRunLock(db, "job", T0)!;
    expect(jobRanOnEtDay(db, "2026-12-04")).toBe(false); // still open
    finishRun(db, id, later(60_000), counts, "done");
    expect(jobRanOnEtDay(db, "2026-12-04")).toBe(true);
    expect(jobRanOnEtDay(db, "2026-12-05")).toBe(false); // another day
  });

  it("a script row, a crashed (stale) job row and a failed run do not count", () => {
    const db = makeDb();
    finishRun(db, takeRunLock(db, "script", T0)!, later(1000), counts, "done");
    expect(jobRanOnEtDay(db, "2026-12-04")).toBe(false);
    takeRunLock(db, "job", later(2000)); // opens, then crashes
    takeRunLock(db, "job", later(2000 + RUN_STALE_MS + 1)); // closes it as stale, opens another
    expect(db.prepare("SELECT count(*) FROM returns_run WHERE error = 'stale'").pluck().get()).toBe(1);
    expect(jobRanOnEtDay(db, "2026-12-04")).toBe(false);
  });
});
