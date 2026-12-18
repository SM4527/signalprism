import Database from "better-sqlite3";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { migrate } from "@/lib/db";

const sql = (name: string) => readFileSync(join(process.cwd(), "migrations", name), "utf8");
const before = () => readdirSync("migrations").filter((f) => f < "0022").sort();
const columns = (db: Database.Database, t: string) => (db.prepare(`PRAGMA table_info(${t})`).all() as { name: string }[]).map((c) => c.name);

it("creates the stake tables, the CUSIP map and the settings on a fresh database", () => {
  const db = new Database(":memory:");
  migrate(db);
  expect(columns(db, "stake_filing")).toEqual(
    expect.arrayContaining(["accession_no", "form_type", "investor_id", "issuer_cik", "cusip", "event_date", "filed_at", "amendment_no", "is_legacy", "stake_pct", "prev_stake_pct", "item4_excerpt", "doc_url", "historical"]),
  );
  expect(columns(db, "stake_person")).toEqual(expect.arrayContaining(["stake_filing_id", "person_cik", "name", "aggregate_shares", "pct_of_class", "sole_vote", "shared_vote", "sole_disp", "shared_disp"]));
  expect(columns(db, "cusip_map")).toEqual(["cusip6", "issuer_cik", "ticker", "source", "confirmed", "updated_at"]);
  expect(columns(db, "notification_log")).toContain("stake_filing_id");
  db.prepare("INSERT INTO notification_config (id) VALUES (1)").run();
  expect(db.prepare("SELECT investor_13g_mode, investor_13da_min_pp FROM notification_config").get()).toEqual({ investor_13g_mode: "digest", investor_13da_min_pp: "1.0" });
  expect(() => db.prepare("UPDATE notification_config SET investor_13g_mode = 'loud'").run()).toThrow(/CHECK/);
  expect(() => db.prepare("INSERT INTO cusip_map (cusip6, issuer_cik, source, updated_at) VALUES ('1', '2', 'bogus', 't')").run()).toThrow(/CHECK/);
});

it("upgrades from 0021: notification_log keeps rows, ids, UNIQUE dedup_key and both indexes, and accepts 'stake'", () => {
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
  put.run("investor", "inv:f4:1", "held", 0, 1, 0, "0009700001", null);
  put.run("digest", "dg:1", "logged", 0, 0, 0, null, null);
  const rows = () => db.prepare("SELECT * FROM notification_log ORDER BY id").all() as Record<string, unknown>[];
  const old = rows();

  migrate(db);

  expect(rows().map(({ stake_filing_id, f13_investor_id, f13_period, ...r }) => (expect([stake_filing_id, f13_investor_id, f13_period]).toEqual([null, null, null]), r))).toEqual(old);
  const idx = db.prepare("PRAGMA index_list(notification_log)").all() as { name: string; unique: number }[];
  expect(idx.map((i) => i.name)).toEqual(expect.arrayContaining(["notification_log_status", "notification_log_cluster"]));
  expect(() => put.run("signal", "sig:1:1", "held", 0, 0, 0, null, null)).toThrow(/UNIQUE/);
  expect(() => put.run("stake", "inv:stake:1", "held", 0, 0, 0, null, null)).not.toThrow();
  expect(() => put.run("bogus", "x", "held", 0, 0, 0, null, null)).toThrow(/CHECK/);
  expect(db.pragma("foreign_keys", { simple: true })).toBe(1);
  expect(db.pragma("foreign_key_check(notification_log)")).toEqual([]);
});

it("is recorded once and a second migrate() changes nothing", () => {
  const db = new Database(":memory:");
  migrate(db);
  migrate(db);
  expect(db.prepare("SELECT count(*) FROM schema_migrations WHERE name = '0022_stakes.sql'").pluck().get()).toBe(1);
});
