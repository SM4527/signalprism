import Database from "better-sqlite3";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { migrate } from "@/lib/db";

const sql = (name: string) => readFileSync(join(process.cwd(), "migrations", name), "utf8");
const cols = (db: Database.Database) =>
  Object.fromEntries((db.prepare("PRAGMA table_info(company)").all() as { name: string; type: string; notnull: number; dflt_value: string }[]).map((c) => [c.name, c]));

it("adds a boolean in_funds_exposure (no percent column) on a fresh database", () => {
  const db = new Database(":memory:");
  migrate(db);
  expect(cols(db).in_funds_exposure).toMatchObject({ type: "INTEGER", notnull: 1, dflt_value: "0" });
});

it("upgrades a 0.3.x database: existing companies read 0 and stay as they were", () => {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = OFF");
  for (const f of readdirSync("migrations").filter((f) => f < "0018").sort()) db.exec(sql(f));
  db.exec("INSERT INTO company (cik, ticker, name, in_funds, active, added_at) VALUES ('1', 'ACME', 'Acme', 1, 1, '2026-11-01')");
  db.exec(sql("0018_in_funds_exposure.sql"));
  expect(db.prepare("SELECT in_funds, in_funds_exposure, active FROM company").get()).toEqual({ in_funds: 1, in_funds_exposure: 0, active: 1 });
});
