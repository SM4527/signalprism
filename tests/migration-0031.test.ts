import Database from "better-sqlite3";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { migrate } from "@/lib/db";

const sql = (name: string) => readFileSync(join(process.cwd(), "migrations", name), "utf8");
const columns = (db: Database.Database, t: string) => (db.prepare(`PRAGMA table_info(${t})`).all() as { name: string }[]).map((c) => c.name);

it("adds f13_change.note and f13_period.flags_json", () => {
  const db = new Database(":memory:");
  migrate(db);
  expect(columns(db, "f13_change")).toContain("note");
  expect(columns(db, "f13_period")).toContain("flags_json");
});

it("upgrades from 0029 with stored 13Fs: positions and changes are built, nothing is sent", () => {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)");
  db.pragma("foreign_keys = OFF");
  for (const f of readdirSync("migrations").filter((f) => f < "0030").sort()) {
    db.exec(sql(f));
    db.prepare("INSERT INTO schema_migrations VALUES (?, 't')").run(f);
  }
  db.prepare("INSERT INTO investor (slug, display_name, created_at) VALUES ('a', 'A', 't')").run();
  db.prepare("INSERT INTO investor_filer (investor_id, filer_cik) VALUES (1, '0000000001')").run();
  const filing = db.prepare(
    "INSERT INTO f13_filing (accession_no, investor_id, filer_cik, period_of_report, filed_at, applied, is_latest, doc_url, created_at) VALUES (?, 1, '0000000001', ?, ?, 1, ?, 'u', 't')",
  );
  const holding = db.prepare("INSERT INTO f13_holding (f13_filing_id, cusip, cusip6, name_of_issuer, value_usd, shares) VALUES (?, ?, ?, ?, ?, ?)");
  filing.run("A-1", "2026-06-30", "2026-08-14", 0);
  holding.run(1, "111111101", "111111", "KEEP CO", "1000", "100");
  holding.run(1, "222222201", "222222", "GONE CO", "500", "50");
  filing.run("A-2", "2026-09-30", "2026-11-14", 1);
  holding.run(2, "111111101", "111111", "KEEP CO", "2000", "200");
  holding.run(2, "333333301", "333333", "FRESH CO", "700", "70");
  migrate(db);
  expect(db.prepare("SELECT period, kind, cusip, prev_period, shares_prev, shares_now, in_summary, note FROM f13_change ORDER BY cusip").all()).toEqual([
    { period: "2026-09-30", kind: "added", cusip: "111111101", prev_period: "2026-06-30", shares_prev: "100", shares_now: "200", in_summary: 1, note: null },
    { period: "2026-09-30", kind: "exited", cusip: "222222201", prev_period: "2026-06-30", shares_prev: "50", shares_now: null, in_summary: 1, note: null },
    { period: "2026-09-30", kind: "new", cusip: "333333301", prev_period: "2026-06-30", shares_prev: null, shares_now: "70", in_summary: 1, note: null },
  ]);
  expect(db.prepare("SELECT count(*) FROM f13_position").pluck().get()).toBe(4);
  expect(db.prepare("SELECT count(*) FROM notification_log").pluck().get()).toBe(0);
  // A second migrate() changes nothing.
  const snap = JSON.stringify(db.prepare("SELECT * FROM f13_change").all());
  migrate(db);
  expect(JSON.stringify(db.prepare("SELECT * FROM f13_change").all())).toBe(snap);
});
