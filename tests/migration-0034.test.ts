import Database from "better-sqlite3";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { migrate } from "@/lib/db";

const columns = (db: Database.Database) => (db.prepare("PRAGMA table_info(filer_parse_error)").all() as { name: string }[]).map((c) => c.name);

it("a fresh database has filer_parse_error.retried_at, nullable", () => {
  const db = new Database(":memory:");
  migrate(db);
  expect(columns(db)).toContain("retried_at");
  db.prepare("INSERT INTO filer_parse_error (accession_no, filer_cik, filed_at, error) VALUES ('A-1', '0009999001', '2026-11-14', 'schema')").run();
  expect(db.prepare("SELECT retried_at FROM filer_parse_error").pluck().get()).toBeNull();
});

it("a database at 0033 keeps its filer_parse_error rows, with retried_at null", () => {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)");
  db.pragma("foreign_keys = OFF");
  for (const f of readdirSync("migrations").filter((f) => f < "0034").sort()) {
    db.exec(readFileSync(join(process.cwd(), "migrations", f), "utf8"));
    db.prepare("INSERT INTO schema_migrations VALUES (?, 't')").run(f);
  }
  expect(columns(db)).not.toContain("retried_at");
  const ins = db.prepare("INSERT INTO filer_parse_error (accession_no, filer_cik, filed_at, error) VALUES (?, '0009999001', ?, ?)");
  ins.run("A-1", "2026-11-14", "summary");
  ins.run("A-2", "2026-11-15", "malformed_xml");
  const before = db.prepare("SELECT accession_no, filer_cik, investor_id, filed_at, error FROM filer_parse_error ORDER BY accession_no").all();

  migrate(db);

  expect(db.prepare("SELECT accession_no, filer_cik, investor_id, filed_at, error FROM filer_parse_error ORDER BY accession_no").all()).toEqual(before);
  expect(db.prepare("SELECT retried_at FROM filer_parse_error").pluck().all()).toEqual([null, null]);
});
