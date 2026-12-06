import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openDb } from "@/lib/db";
import { seedSample } from "@/lib/seed-sample";
import { seedDefaults } from "@/lib/signals/rules";
import { takeRunLock } from "@/lib/returns/run-lock";
import { dump } from "./helpers";

let dir = "";
let path = "";
beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "sp-fr-"));
  path = join(dir, "db.sqlite");
  const db = openDb(path);
  seedDefaults(db);
  seedSample(db, new Date().toISOString().slice(0, 10));
  db.close();
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const env = () => ({ DATA_MODE: "mock", DB_PATH: path, PRICE_PROVIDER: "mock" });
// Async so the event loop is free; the sample stack is entirely local (the mock provider makes no request).
const run = (args: string[], e: Record<string, string> = env()) =>
  new Promise<{ status: number; stdout: string; stderr: string }>((ok) => {
    execFile(
      "node",
      ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "scripts/fill-returns.ts", ...args],
      { cwd: process.cwd(), env: { PATH: process.env.PATH, NODE_ENV: "test", ...e }, timeout: 60_000, encoding: "utf8" },
      (err, stdout, stderr) => ok({ status: err ? (typeof err.code === "number" ? err.code : 1) : 0, stdout, stderr }),
    );
  });
const count = (sql: string) => {
  const db = openDb(path);
  try {
    return db.prepare(sql).pluck().get() as number;
  } finally {
    db.close();
  }
};

// Each test starts one or more node processes; a loaded full run needs more than the 5 s default.
describe("scripts/fill-returns.ts", { timeout: 60_000 }, () => {
  it("rejects bad arguments with exit 2 before touching anything", async () => {
    for (const args of [["--limit"], ["--limit", "0"], ["--limit", "x"], ["--ticker"], ["--bogus"], ["--dry-run", "--dry-run"], ["--max-new-tickers", "1.5"]]) {
      const r = await run(args);
      expect(r.status, args.join(" ")).toBe(2);
      expect(r.stderr).toContain("Usage");
    }
    expect(count("SELECT count(*) FROM signal_return")).toBe(0);
  });

  it("--dry-run makes no provider request, writes no row and takes no lock", async () => {
    const r = await run(["--dry-run"]);
    expect(r.status, r.stderr).toBe(0);
    expect(r.stdout).toContain("dry run: no request was made");
    expect(r.stdout).toMatch(/\d+ tickers due, \d+ provider requests/);
    expect(count("SELECT count(*) FROM price_bar")).toBe(0);
    expect(count("SELECT count(*) FROM price_fetch")).toBe(0);
    expect(count("SELECT count(*) FROM signal_return")).toBe(0);
    expect(count("SELECT count(*) FROM returns_run")).toBe(0);
  });

  it("refuses while a returns run holds the lock, with zero provider requests", async () => {
    const db = openDb(path);
    const id = takeRunLock(db, "job", new Date())!;
    db.close();
    const r = await run([]);
    expect(r.status).toBe(1);
    expect(r.stdout).toContain("a returns run is in progress");
    expect(count("SELECT count(*) FROM price_bar")).toBe(0);
    const open = openDb(path);
    open.prepare("DELETE FROM returns_run WHERE id = ?").run(id);
    open.close();
  });

  it("fills the sample, is idempotent, and records a script run", async () => {
    const first = await run([]);
    expect(first.status, first.stderr + first.stdout).toBe(0);
    expect(count("SELECT count(*) FROM signal_return WHERE status = 'ok'")).toBeGreaterThan(5);
    expect(count("SELECT count(*) FROM signal_return WHERE status = 'pending'")).toBeGreaterThan(0);
    expect(count("SELECT count(*) FROM returns_run WHERE kind = 'script' AND finished_at IS NOT NULL AND stopped = 'done'")).toBe(1);
    const db = openDb(path);
    const before = dump(db);
    db.close();
    const second = await run([]);
    expect(second.status, second.stderr).toBe(0);
    expect(second.stdout).toContain("0 provider requests");
    const db2 = openDb(path);
    expect(dump(db2)).toEqual(before);
    db2.close();
  });

  it("--recompute rewrites ok rows to the same values and leaves tickers whose rows are not yet due alone", async () => {
    const db = openDb(path);
    const before = dump(db);
    const notDue = before.filter((d) => d.status === "pending" && d.base_date === null);
    expect(notDue.length).toBeGreaterThan(0);
    db.prepare("UPDATE signal_return SET ret_pct = '1.0000' WHERE status = 'ok'").run();
    db.close();
    const r = await run(["--recompute"]);
    expect(r.status, r.stderr).toBe(0);
    const db2 = openDb(path);
    const after = dump(db2);
    db2.close();
    expect(after.filter((d) => d.status === "ok")).toEqual(before.filter((d) => d.status === "ok"));
    // Never fetched, so still exactly as they were: no base date, no not_found.
    for (const row of notDue) expect(after.find((d) => d.signal_id === row.signal_id && d.horizon_days === row.horizon_days)).toEqual(row);
  });

  it("--max-new-tickers 1 stops at the reserve and says where to resume", async () => {
    const other = join(dir, "reserve.sqlite");
    const db = openDb(other);
    seedDefaults(db);
    seedSample(db, new Date().toISOString().slice(0, 10));
    db.close();
    const r = await run(["--max-new-tickers", "1"], { ...env(), DB_PATH: other });
    expect(r.status).toBe(1); // the benchmark took the one new ticker
    expect(r.stdout).toContain("stopped: reserve");
    expect(r.stdout).toContain("to resume");
  });
});
