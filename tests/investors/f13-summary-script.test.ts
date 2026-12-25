import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { openDb } from "@/lib/db";
import { ingestF13Filing } from "@/lib/investors/f13-ingest";
import { buildSummary, queueF13Notifications } from "@/lib/investors/f13-summary";
import { summaryReport, SummaryReportError } from "@/lib/investors/f13-summary-report";
import { seedInvestors } from "@/lib/investors/seed";
import { seedDefaults } from "@/lib/signals/rules";
import { ACTIVIST_CIK, SAMPLE_ACTIVIST, f13Xml } from "./helpers";

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

const T = (iso: string) => new Date(`${iso}T15:00:00Z`);
function build(path: string) {
  const db = openDb(path);
  seedDefaults(db);
  seedInvestors(db, [SAMPLE_ACTIVIST], T("2026-11-26"));
  const id = db.prepare("SELECT id FROM investor WHERE slug = 'sample-activist'").pluck().get() as number;
  for (const [d, a, f] of [["synthetic_chg_prev", "P-1", "2026-08-10"], ["synthetic_chg_now", "N-1", "2026-11-10"]]) {
    ingestF13Filing(db, { accession: a, filerCik: ACTIVIST_CIK, investorId: id, filedAt: f, primaryXml: f13Xml(d, "primary_doc.xml"), infoTableXml: f13Xml(d, "infotable.xml") }, T(f));
  }
  return { db, id };
}
const log = (db: ReturnType<typeof openDb>) => db.prepare("SELECT count(*) FROM notification_log").pluck().get();

describe("summaryReport", () => {
  it("prints the exact title and body, the lengths, and why the gate would not send (mock, then an old filing)", () => {
    const { db, id } = build(":memory:");
    const built = buildSummary(db, id, "2026-09-30")!;
    const lines = summaryReport(db, "sample-activist", "2026-09-30", T("2026-11-12"), true);
    expect(lines).toContain(`Title: ${built.title}`);
    for (const l of built.body.split("\n")) expect(lines).toContain(`  ${l}`);
    expect(lines.join("\n")).toMatch(/Lengths: title \d+\/250, body \d+\/1024, url \d+\/512/);
    expect(lines).toContain("  - checked as a live poll; this stack is mock");
    const live = summaryReport(db, "sample-activist", "2026-09-30", T("2026-11-12"), false);
    expect(live.join("\n")).toContain("WOULD SEND");
    const late = summaryReport(db, "sample-activist", "2026-09-30", T("2027-02-15"), false);
    expect(late.join("\n")).toContain("would NOT send");
    expect(late.join("\n")).toMatch(/older than 14 days/);
    expect(late.join("\n")).toMatch(/120 days/);
    expect(log(db)).toBe(0);
  });

  it("an already summarized period: no correction due, then the due correction, still queuing nothing itself", () => {
    const { db, id } = build(":memory:");
    queueF13Notifications(db, id, { mock: false, trigger: "poll" }, T("2026-11-12"));
    expect(log(db)).toBe(1);
    expect(summaryReport(db, "sample-activist", "2026-09-30", T("2026-11-13"), false).join("\n")).toContain("No correction due");
    db.prepare("UPDATE f13_change SET shares_change = '1' WHERE period = '2026-09-30' AND kind = 'added'").run();
    const text = summaryReport(db, "sample-activist", "2026-09-30", T("2026-11-13"), false).join("\n");
    expect(text).toContain("A correction would be due");
    expect(log(db)).toBe(1);
  });

  it("unknown investor and a period not on file are errors that say what is on file", () => {
    const { db } = build(":memory:");
    expect(() => summaryReport(db, "nope", "2026-09-30", new Date(), true)).toThrow(SummaryReportError);
    expect(() => summaryReport(db, "sample-activist", "2020-12-31", new Date(), true)).toThrow(/on file: 2026-09-30, 2026-06-30/);
  });

  it("has no way to send or queue: the report and script never import the queue writer and have no --send option", () => {
    const report = readFileSync("src/lib/investors/f13-summary-report.ts", "utf8");
    const script = readFileSync("scripts/f13-summary.ts", "utf8");
    expect(report).not.toMatch(/queueF13Notifications|queueRefresh|INSERT|UPDATE|notification_log/);
    expect(script).not.toMatch(/queueF13Notifications|queueRefresh|openDb|INSERT|UPDATE/);
    expect(script).toContain("readonly: true");
    expect(`${report}${script}`).not.toMatch(/["']--send["']/);
  });
});

describe("npm run f13:summary", () => {
  const run = (dbPath: string, ...args: string[]) =>
    spawnSync("node", ["scripts/f13-summary.ts", ...args], { env: { ...process.env, DB_PATH: dbPath, DATA_MODE: "mock" }, encoding: "utf8" });

  it("prints the summary from a database file, changes nothing, and rejects --send and bad arguments", () => {
    const dir = mkdtempSync(join(tmpdir(), "f13sum-"));
    dirs.push(dir);
    const path = join(dir, "t.db");
    const { db, id } = build(path);
    const title = buildSummary(db, id, "2026-09-30")!.title;
    db.close();
    const ok = run(path, "--investor", "sample-activist", "--period", "2026-09-30", "--dry-run");
    expect(ok.status).toBe(0);
    expect(ok.stdout).toContain(`Title: ${title}`);
    expect(ok.stdout).toContain("checked as a live poll; this stack is mock");
    expect(run(path, "--investor", "sample-activist", "--period", "2026-09-30", "--send").status).toBe(2);
    expect(run(path, "--investor", "sample-activist").status).toBe(2);
    expect(run(path, "--investor", "nope", "--period", "2026-09-30").status).toBe(2);
    expect(run(path, "--investor", "sample-activist", "--period", "2020-12-31").status).toBe(2);
    const after = openDb(path);
    expect(log(after)).toBe(0);
    expect(after.prepare("SELECT summary_sent_at FROM f13_period WHERE period = '2026-09-30'").pluck().get()).toBeNull();
    after.close();
  }, 60_000);
});
