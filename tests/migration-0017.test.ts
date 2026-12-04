import Database from "better-sqlite3";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { migrate } from "@/lib/db";

const sql = (name: string) => readFileSync(join(process.cwd(), "migrations", name), "utf8");
const columns = (db: Database.Database) =>
  Object.fromEntries((db.prepare("PRAGMA table_info(signal)").all() as { name: string; type: string; notnull: number; dflt_value: string }[]).map((c) => [c.name, c]));

it("adds round_trip and sold_same_day_shares on a fresh database", () => {
  const db = new Database(":memory:");
  migrate(db);
  const c = columns(db);
  expect(c.round_trip).toMatchObject({ type: "INTEGER", notnull: 1, dflt_value: "0" });
  expect(c.sold_same_day_shares).toMatchObject({ type: "TEXT", notnull: 1, dflt_value: "'0'" });
});

it("upgrades a 0.3.x database: existing signals read round_trip 0 and sold '0'", () => {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = OFF");
  for (const f of readdirSync("migrations").filter((f) => f < "0017").sort()) db.exec(sql(f));
  db.exec(`INSERT INTO signal (id, filing_id, owner_id, issuer_cik, txn_date, shares, value, avg_price, lag_days)
           VALUES (1, 1, 1, '1', '2026-11-01', '1', '1', '1', 0)`);
  db.exec(sql("0017_round_trip.sql"));
  expect(db.prepare("SELECT round_trip, sold_same_day_shares FROM signal").get()).toEqual({ round_trip: 0, sold_same_day_shares: "0" });
});
