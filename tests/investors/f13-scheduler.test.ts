import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ingestF13Filing } from "@/lib/investors/f13-ingest";
import { Scheduler, runF13DailyStatuses } from "@/lib/scheduler";
import { SecClient } from "@/lib/sec/client";
import { ACTIVIST_CIK, f13Xml, investorId, setupInvestorDb } from "./helpers";

/** Wednesday 2026-11-18, 10:00 ET. The Q3 flag date is Thursday 2026-11-19. */
const WED = "2026-11-18T15:00:00Z";
const THU = "2026-11-19T15:00:00Z";
beforeEach(() => vi.useFakeTimers({ now: new Date(WED) }));
afterEach(() => vi.useRealTimers());

function make(withStatuses = true) {
  const db = setupInvestorDb();
  db.prepare("UPDATE ticker_map SET updated_at = '2099-01-01T00:00:00Z'").run();
  db.prepare("INSERT INTO investor_filer (investor_id, filer_cik, label) VALUES (?, '0009999002', 'Second filer')").run(investorId(db));
  const put = (dir: string, accession: string, filedAt: string, period: string, filer = ACTIVIST_CIK) => {
    const sub = (x: string) => x.replace(/\d{2}-\d{2}-\d{4}/g, period);
    ingestF13Filing(db, { accession, filerCik: filer, investorId: investorId(db), filedAt, primaryXml: sub(f13Xml(dir, "primary_doc.xml")), infoTableXml: sub(f13Xml(dir, "infotable.xml")) }, new Date(`${filedAt}T12:00:00Z`));
  };
  put("synthetic_hr_older_period", "A2", "2026-08-10", "06-30-2026");
  put("synthetic_hr_untracked", "B2", "2026-08-11", "06-30-2026", "0009999002");
  put("synthetic_hr_older_period", "A3", "2026-11-10", "09-30-2026");
  const runF13Statuses = vi.fn((now: Date) => runF13DailyStatuses(db, now));
  const logs: string[] = [];
  const s = new Scheduler({
    db, client: new SecClient({ userAgent: "SignalPrismTest test@example.invalid" }), urls: { dataUrl: "http://127.0.0.1:1", archivesUrl: "http://127.0.0.1:1" },
    owner: "a", log: (m) => logs.push(m), runF13Statuses: withStatuses ? runF13Statuses : undefined,
  });
  return { db, s, runF13Statuses, logs };
}
const status = (db: ReturnType<typeof setupInvestorDb>, p: string) => db.prepare("SELECT status FROM f13_period WHERE period = ?").pluck().get(p);

describe("daily 13F status evaluation", () => {
  it("a poll tick never runs it", async () => {
    const { s, runF13Statuses } = make();
    await s.tick();
    expect(runF13Statuses).not.toHaveBeenCalled();
    s.stop();
  });

  it("only the lock holder runs it, once per Eastern day, from the heartbeat; the period flips on the flag date with no new filing", async () => {
    const { db, s, runF13Statuses, logs } = make();
    expect(s.runF13StatusesIfDue()).toBe(false); // not the lock holder yet
    s.start();
    await vi.advanceTimersByTimeAsync(0);
    // The seed ingests evaluated every period on 2026-11-10 / 08-xx; today (11-18) is later, so it is due.
    await vi.advanceTimersByTimeAsync(60_000);
    expect(runF13Statuses).toHaveBeenCalledTimes(1);
    expect(status(db, "2026-09-30")).toBe("waiting");
    expect(logs.some((l) => /^13F statuses: \d+ periods, \d+ changed, \d+ open flags$/.test(l))).toBe(true);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(runF13Statuses).toHaveBeenCalledTimes(1); // evaluated today already
    vi.setSystemTime(new Date(THU));
    await vi.advanceTimersByTimeAsync(60_000);
    expect(runF13Statuses).toHaveBeenCalledTimes(2);
    expect(status(db, "2026-09-30")).toBe("filer_missing");
    expect(db.prepare("SELECT count(*) FROM notification_log").pluck().get()).toBe(0);
    s.stop();
  });

  it("a failure is logged as an error class only and does not end the chain; no dependency means no run", async () => {
    const { s, logs } = make();
    const boom = new Scheduler({
      db: (s as unknown as { d: { db: never } }).d.db, client: new SecClient({ userAgent: "x test@example.invalid" }), urls: { dataUrl: "", archivesUrl: "" }, owner: "b",
      log: (m) => logs.push(m), runF13Statuses: () => { throw new TypeError("secret detail"); },
    });
    boom.start();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(logs).toContain("13F statuses failed: TypeError");
    expect(logs.join("\n")).not.toContain("secret detail");
    boom.stop();
    s.stop();
    expect(make(false).s.runF13StatusesIfDue()).toBe(false);
  });
});
