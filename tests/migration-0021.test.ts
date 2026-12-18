import Database from "better-sqlite3";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { migrate } from "@/lib/db";

const sql = (name: string) => readFileSync(join(process.cwd(), "migrations", name), "utf8");
const before = () => readdirSync("migrations").filter((f) => f < "0021").sort();
const columns = (db: Database.Database, t: string) => (db.prepare(`PRAGMA table_info(${t})`).all() as { name: string }[]).map((c) => c.name);

it("creates the investor tables and columns on a fresh database", () => {
  const db = new Database(":memory:");
  migrate(db);
  for (const t of ["investor", "investor_filer", "investor_excluded_issuer", "investor_exclusion_unresolved", "filer_cursor", "filer_filing_deferred", "filer_parse_error"]) {
    expect(columns(db, t).length, t).toBeGreaterThan(0);
  }
  expect(columns(db, "company")).toContain("in_followed");
  expect(columns(db, "signal")).toEqual(expect.arrayContaining(["investor_id", "source"]));
  expect(columns(db, "notification_config")).toContain("investor_f4_min_value");
});

it("upgrades from 0020: notification_log keeps its rows, ids, UNIQUE dedup_key and both indexes, and accepts 'investor'", () => {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  db.exec("CREATE TABLE schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)");
  db.pragma("foreign_keys = OFF");
  for (const f of before()) {
    db.exec(sql(f));
    db.prepare("INSERT INTO schema_migrations VALUES (?, 't')").run(f);
  }
  db.pragma("foreign_keys = ON");
  const put = db.prepare(
    "INSERT INTO notification_log (kind, dedup_key, status, priority, digest, attempts, payload_json, created_at, issuer_cik, insiders_json) VALUES (?, ?, ?, ?, ?, ?, '{}', '2026-11-01T00:00:00Z', ?, ?)",
  );
  put.run("signal", "sig:1:1", "sent", 1, 0, 2, "0009000001", null);
  put.run("cluster", "cl:1", "held", 1, 1, 0, "0009000001", '["a","b"]');
  put.run("digest", "dg:1", "logged", 0, 0, 0, null, null);
  const rows = () => db.prepare("SELECT * FROM notification_log ORDER BY id").all();
  const old = rows();

  migrate(db);

  // 0022 adds stake_filing_id and 0030 adds f13_investor_id and f13_period (all null here); everything else is untouched.
  expect((rows() as Record<string, unknown>[]).map(({ stake_filing_id, f13_investor_id, f13_period, ...r }) => (expect([stake_filing_id, f13_investor_id, f13_period]).toEqual([null, null, null]), r))).toEqual(old);
  expect(db.prepare("SELECT count(*) FROM notification_log").pluck().get()).toBe(3);
  const idx = (db.prepare("PRAGMA index_list(notification_log)").all() as { name: string; unique: number }[]);
  expect(idx.map((i) => i.name)).toEqual(expect.arrayContaining(["notification_log_status", "notification_log_cluster"]));
  expect(idx.some((i) => i.unique === 1)).toBe(true); // the dedup_key UNIQUE (auto index)
  expect(() => put.run("signal", "sig:1:1", "held", 0, 0, 0, null, null)).toThrow(/UNIQUE/);
  expect(() => put.run("investor", "inv:f4:1", "held", 0, 0, 0, null, null)).not.toThrow();
  expect(() => put.run("bogus", "x", "held", 0, 0, 0, null, null)).toThrow(/CHECK/);
  expect(db.pragma("foreign_keys", { simple: true })).toBe(1); // restored after the run
  expect(db.pragma("foreign_key_check(notification_log)")).toEqual([]);
});

it("is recorded once and a second migrate() changes nothing", () => {
  const db = new Database(":memory:");
  migrate(db);
  migrate(db);
  expect(db.prepare("SELECT count(*) FROM schema_migrations WHERE name = '0021_investors.sql'").pluck().get()).toBe(1);
});
