import Database from "better-sqlite3";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { migrate } from "@/lib/db";

const sql = (name: string) => readFileSync(join(process.cwd(), "migrations", name), "utf8");
const before = () => readdirSync("migrations").filter((f) => f < "0023").sort();
const columns = (db: Database.Database, t: string) => (db.prepare(`PRAGMA table_info(${t})`).all() as { name: string }[]).map((c) => c.name);

it("creates the 13F tables and the new columns on a fresh database", () => {
  const db = new Database(":memory:");
  migrate(db);
  expect(columns(db, "f13_filing")).toEqual([
    "id", "accession_no", "investor_id", "filer_cik", "period_of_report", "filed_at", "amendment_type", "applied", "is_latest",
    "total_value_usd", "row_count", "doc_url", "created_at", "amendment_no", "report_type", "other_managers_json", "superseded_by", "parse_warning", "form13f_file_number",
  ]);
  expect(columns(db, "f13_holding")).toEqual([
    "id", "f13_filing_id", "cusip", "cusip6", "name_of_issuer", "title_of_class", "value_usd", "shares", "put_call", "ssh_prn_type",
  ]);
  expect(columns(db, "filer_filing_deferred")).toEqual(expect.arrayContaining(["report_date", "processed_at"]));
  expect(columns(db, "signal")).toContain("superinvestor_json");
  db.prepare("INSERT INTO investor (slug, display_name, created_at) VALUES ('a', 'A', 't')").run();
  const put = db.prepare("INSERT INTO f13_filing (accession_no, investor_id, filer_cik, period_of_report, filed_at, amendment_type, doc_url, created_at) VALUES (?, 1, '1', '2026-09-30', '2026-11-14', ?, 'u', 't')");
  put.run("A-1", null);
  put.run("A-2", "RESTATEMENT");
  put.run("A-3", "NEW HOLDINGS");
  expect(() => put.run("A-1", null)).toThrow(/UNIQUE/);
  expect(() => put.run("A-4", "AMENDED")).toThrow(/CHECK/);
});

it("upgrades from 0022: existing deferred rows and signals keep their data, the new columns are NULL", () => {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)");
  db.pragma("foreign_keys = OFF");
  for (const f of before()) {
    db.exec(sql(f));
    db.prepare("INSERT INTO schema_migrations VALUES (?, 't')").run(f);
  }
  db.prepare("INSERT INTO filer_filing_deferred (accession_no, filer_cik, form_type, filed_at, first_seen_at) VALUES ('D-1', '1', '13F-HR', '2026-11-14', 't')").run();
  migrate(db);
  expect(db.prepare("SELECT accession_no, report_date, processed_at FROM filer_filing_deferred").get()).toEqual({ accession_no: "D-1", report_date: null, processed_at: null });
  expect(db.prepare("SELECT count(*) FROM f13_filing").pluck().get()).toBe(0);
});

it("is recorded once and a second migrate() changes nothing", () => {
  const db = new Database(":memory:");
  migrate(db);
  migrate(db);
  expect(db.prepare("SELECT count(*) FROM schema_migrations WHERE name = '0023_f13.sql'").pluck().get()).toBe(1);
});
