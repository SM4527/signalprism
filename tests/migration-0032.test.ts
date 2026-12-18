import Database from "better-sqlite3";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { migrate } from "@/lib/db";

const sql = (name: string) => readFileSync(join(process.cwd(), "migrations", name), "utf8");
const columns = (db: Database.Database, t: string) => (db.prepare(`PRAGMA table_info(${t})`).all() as { name: string }[]).map((c) => c.name);

it("adds the B4 columns and the open-flag index on a fresh database", () => {
  const db = new Database(":memory:");
  migrate(db);
  expect(columns(db, "f13_filing")).toContain("form13f_file_number");
  expect(columns(db, "f13_period")).toEqual(expect.arrayContaining(["completed_via", "evaluated_on", "diff_final"]));
  expect(db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'f13_filer_issue_open'").pluck().get()).toBe("f13_filer_issue_open");
});

it("upgrades from 0031: applies a stored NEW HOLDINGS that has rows, builds statuses as 'migration', sends nothing", () => {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)");
  db.pragma("foreign_keys = OFF");
  for (const f of readdirSync("migrations").filter((f) => f < "0032").sort()) {
    db.exec(sql(f));
    db.prepare("INSERT INTO schema_migrations VALUES (?, 't')").run(f);
  }
  db.prepare("INSERT INTO investor (slug, display_name, enabled, created_at) VALUES ('a', 'A', 1, 't')").run();
  db.prepare("INSERT INTO investor_filer (investor_id, filer_cik) VALUES (1, '0000000001')").run();
  const filing = db.prepare(
    "INSERT INTO f13_filing (accession_no, investor_id, filer_cik, period_of_report, filed_at, amendment_type, applied, is_latest, doc_url, created_at) VALUES (?, 1, '0000000001', '2026-09-30', ?, ?, ?, 0, 'u', 't')",
  );
  filing.run("A-1", "2026-11-14", null, 1);
  filing.run("A-2", "2026-11-20", "NEW HOLDINGS", 0);
  filing.run("A-3", "2026-11-21", "NEW HOLDINGS", 0);
  const row = db.prepare("INSERT INTO f13_holding (f13_filing_id, cusip, cusip6, name_of_issuer, value_usd, shares) VALUES (?, ?, ?, 'X', ?, ?)");
  row.run(1, "123456789", "123456", "100", "10");
  row.run(2, "223456789", "223456", "50", "5"); // this one has rows; A-3 has none
  migrate(db);
  expect(db.prepare("SELECT accession_no AS a, applied FROM f13_filing ORDER BY id").all()).toEqual([{ a: "A-1", applied: 1 }, { a: "A-2", applied: 1 }, { a: "A-3", applied: 0 }]);
  expect(db.prepare("SELECT cusip FROM f13_position ORDER BY cusip").pluck().all()).toEqual(["123456789", "223456789"]);
  expect(db.prepare("SELECT period, status, completed_via AS via, diff_final AS final FROM f13_period").all()).toEqual([{ period: "2026-09-30", status: "no_previous", via: "migration", final: 0 }]);
  expect(db.prepare("SELECT is_latest FROM f13_filing ORDER BY id").pluck().all()).toEqual([1, 1, 0]);
  expect(db.prepare("SELECT count(*) FROM notification_log").pluck().get()).toBe(0);
  migrate(db);
  expect(db.prepare("SELECT count(*) FROM schema_migrations WHERE name = '0032_f13_status.sql'").pluck().get()).toBe(1);
});
