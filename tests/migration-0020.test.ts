import Database from "better-sqlite3";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { migrate } from "@/lib/db";

const sql = (name: string) => readFileSync(join(process.cwd(), "migrations", name), "utf8");
const put = (db: Database.Database, kind: string, stopped: string | null = null) =>
  db.prepare("INSERT INTO returns_run (kind, started_at, heartbeat_at, stopped) VALUES (?, 't', 't', ?)").run(kind, stopped);

it("creates returns_run on a fresh database", () => {
  const db = new Database(":memory:");
  migrate(db);
  const cols = (db.prepare("PRAGMA table_info(returns_run)").all() as { name: string }[]).map((c) => c.name);
  expect(cols).toEqual(["id", "kind", "started_at", "heartbeat_at", "finished_at", "tickers", "calls", "ok", "pending", "unavailable", "stopped", "error"]);
});

it("applies on top of 0019 and starts empty", () => {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = OFF");
  for (const f of readdirSync("migrations").filter((f) => f < "0020").sort()) db.exec(sql(f));
  db.exec(sql("0020_returns_run.sql"));
  expect(db.prepare("SELECT count(*) FROM returns_run").pluck().get()).toBe(0);
});

it("accepts only job/script and the five stop reasons", () => {
  const db = new Database(":memory:");
  migrate(db);
  for (const s of ["done", "budget", "guard", "reserve", "spy", null]) put(db, "job", s);
  put(db, "script");
  expect(() => put(db, "cron")).toThrow();
  expect(() => put(db, "job", "other")).toThrow();
});
