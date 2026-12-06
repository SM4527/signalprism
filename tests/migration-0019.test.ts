import Database from "better-sqlite3";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { migrate } from "@/lib/db";

const sql = (name: string) => readFileSync(join(process.cwd(), "migrations", name), "utf8");
const insert = (db: Database.Database, status: string, reason: string | null, id = 1, horizon = 30) =>
  db.prepare("INSERT INTO signal_return (signal_id, horizon_days, status, reason) VALUES (?, ?, ?, ?)").run(id, horizon, status, reason);

it("creates signal_return on a fresh database with the section 4 columns", () => {
  const db = new Database(":memory:");
  migrate(db);
  const cols = (db.prepare("PRAGMA table_info(signal_return)").all() as { name: string }[]).map((c) => c.name);
  expect(cols).toEqual([
    "signal_id", "horizon_days", "status", "reason", "ticker", "base_date", "base_close", "target_date", "price_date", "close",
    "bench_ticker", "bench_base_close", "bench_close", "ret_pct", "bench_ret_pct", "excess_pp", "computed_at", "error",
  ]);
});

it("applies on top of a 0.4.0 database and leaves signals alone", () => {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = OFF");
  for (const f of readdirSync("migrations").filter((f) => f < "0019").sort()) db.exec(sql(f));
  db.exec(`INSERT INTO signal (id, filing_id, owner_id, issuer_cik, txn_date, shares, value, avg_price, lag_days)
           VALUES (1, 1, 1, '1', '2026-11-01', '1', '1', '1', 0)`);
  db.exec(sql("0019_signal_return.sql"));
  expect(db.prepare("SELECT count(*) FROM signal").pluck().get()).toBe(1);
  expect(db.prepare("SELECT count(*) FROM signal_return").pluck().get()).toBe(0);
});

it("accepts the five fixed reasons only with status unavailable", () => {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = OFF");
  migrate(db);
  ["no_price_ticker", "not_found", "out_of_range", "no_bars_after", "missing_bar"].forEach((r, i) => insert(db, "unavailable", r, i + 1));
  insert(db, "pending", null, 10);
  insert(db, "ok", null, 11);
  expect(() => insert(db, "unavailable", "other", 20)).toThrow();
  expect(() => insert(db, "unavailable", null, 21)).toThrow();
  expect(() => insert(db, "pending", "missing_bar", 22)).toThrow();
  expect(() => insert(db, "done", null, 23)).toThrow();
});

it("is one row per signal and horizon", () => {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = OFF");
  migrate(db);
  insert(db, "pending", null);
  expect(() => insert(db, "pending", null)).toThrow();
  insert(db, "pending", null, 1, 90);
});
