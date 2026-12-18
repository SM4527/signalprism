import Database from "better-sqlite3";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { migrate } from "@/lib/db";

const sql = (name: string) => readFileSync(join(process.cwd(), "migrations", name), "utf8");
const columns = (db: Database.Database, t: string) => (db.prepare(`PRAGMA table_info(${t})`).all() as { name: string }[]).map((c) => c.name);

it("creates the retention columns and the B3-B5 tables on a fresh database", () => {
  const db = new Database(":memory:");
  migrate(db);
  expect(columns(db, "f13_holding")).toEqual(expect.arrayContaining(["put_call", "ssh_prn_type"]));
  expect(columns(db, "f13_filing")).toEqual(expect.arrayContaining(["amendment_no", "report_type", "other_managers_json", "superseded_by", "parse_warning"]));
  expect(columns(db, "f13_period")).toEqual([
    "investor_id", "period", "status", "deadline", "expected_filers_json", "completed_at", "total_value_usd", "summary_sent_at", "corrected_at", "version", "flags_json",
    "completed_via", "evaluated_on", "diff_final", // 0032
    "summary_items_json", // 0033
  ]);
  expect(columns(db, "f13_position")).toEqual([
    "investor_id", "period", "cusip", "cusip6", "issuer_cik", "name_of_issuer", "title_of_class", "shares", "value_usd", "pct_of_portfolio", "sources_json",
  ]);
  expect(columns(db, "f13_change")).toEqual([
    "investor_id", "period", "cusip", "prev_period", "previous_cusip", "kind", "shares_prev", "shares_now", "shares_change", "shares_change_pct",
    "value_prev", "value_now", "pct_prev", "pct_now", "split_ratio", "amended", "excluded", "in_summary", "note",
  ]);
  expect(columns(db, "f13_filer_issue")).toEqual(["id", "investor_id", "filer_cik", "period", "kind", "detail_json", "detected_at", "resolved_at", "resolution"]);
  expect(columns(db, "investor_filer")).toContain("f13_retired_from");
  expect(columns(db, "notification_log")).toEqual(expect.arrayContaining(["f13_investor_id", "f13_period"]));
});

it("upgrades from 0029: existing holdings become SH without put/call, filings default to HOLDINGS, nothing is lost", () => {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)");
  db.pragma("foreign_keys = OFF");
  for (const f of readdirSync("migrations").filter((f) => f < "0030").sort()) {
    db.exec(sql(f));
    db.prepare("INSERT INTO schema_migrations VALUES (?, 't')").run(f);
  }
  db.prepare("INSERT INTO investor (slug, display_name, created_at) VALUES ('a', 'A', 't')").run();
  db.prepare("INSERT INTO investor_filer (investor_id, filer_cik) VALUES (1, '0000000001')").run();
  db.prepare(
    "INSERT INTO f13_filing (accession_no, investor_id, filer_cik, period_of_report, filed_at, applied, is_latest, doc_url, created_at) VALUES ('A-1', 1, '0000000001', '2026-09-30', '2026-11-14', 1, 1, 'u', 't')",
  ).run();
  db.prepare("INSERT INTO f13_holding (f13_filing_id, cusip, cusip6, name_of_issuer, value_usd, shares) VALUES (1, '123456789', '123456', 'X', '100', '10')").run();
  migrate(db);
  expect(db.prepare("SELECT put_call, ssh_prn_type, shares, value_usd FROM f13_holding").all()).toEqual([{ put_call: null, ssh_prn_type: "SH", shares: "10", value_usd: "100" }]);
  expect(db.prepare("SELECT report_type, amendment_no, other_managers_json, superseded_by, parse_warning FROM f13_filing").get()).toEqual({
    report_type: "HOLDINGS", amendment_no: null, other_managers_json: null, superseded_by: null, parse_warning: null,
  });
  expect(db.prepare("SELECT f13_retired_from FROM investor_filer").pluck().get()).toBeNull();
  // The migration hook (0032's step runs the full pass) builds positions for what is already stored, and sends nothing.
  expect(db.prepare("SELECT period, cusip, shares, value_usd, pct_of_portfolio, sources_json FROM f13_position").all()).toEqual([
    { period: "2026-09-30", cusip: "123456789", shares: "10", value_usd: "100", pct_of_portfolio: "100.0000", sources_json: '{"accessions":["A-1"]}' },
  ]);
  expect(db.prepare("SELECT period, total_value_usd, status FROM f13_period").all()).toEqual([{ period: "2026-09-30", total_value_usd: "100", status: "no_previous" }]);
  expect(db.prepare("SELECT count(*) FROM notification_log").pluck().get()).toBe(0);
  expect(db.prepare("SELECT count(*) FROM f13_change").pluck().get()).toBe(0);
});

it("is recorded once and a second migrate() changes nothing", () => {
  const db = new Database(":memory:");
  migrate(db);
  migrate(db);
  expect(db.prepare("SELECT count(*) FROM schema_migrations WHERE name = '0030_f13_retention.sql'").pluck().get()).toBe(1);
});
