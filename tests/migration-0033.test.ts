import Database from "better-sqlite3";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { migrate } from "@/lib/db";

const sql = (name: string) => readFileSync(join(process.cwd(), "migrations", name), "utf8");
const columns = (db: Database.Database, t: string) => (db.prepare(`PRAGMA table_info(${t})`).all() as { name: string }[]).map((c) => c.name);

it("adds the summary mode (default digest), the sent-items column and the f13 kind on a fresh database", () => {
  const db = new Database(":memory:");
  migrate(db);
  expect(columns(db, "notification_config")).toContain("investor_13f_summary_mode");
  expect(columns(db, "f13_period")).toContain("summary_items_json");
  db.prepare("INSERT INTO notification_config (id) VALUES (1)").run();
  expect(db.prepare("SELECT investor_13f_summary_mode FROM notification_config").pluck().get()).toBe("digest");
  db.prepare("INSERT INTO notification_log (kind, dedup_key, status, payload_json, created_at) VALUES ('f13', 'k', 'held', '{}', 't')").run();
  expect(() => db.prepare("INSERT INTO notification_log (kind, dedup_key, status, payload_json, created_at) VALUES ('nope', 'k2', 'held', '{}', 't')").run()).toThrow();
  expect(() => db.prepare("UPDATE notification_config SET investor_13f_summary_mode = 'loud'").run()).toThrow();
});

it("rebuilds notification_log with every existing kind: rows, ids, dedup keys, statuses and all columns identical; no row is queued", () => {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)");
  db.pragma("foreign_keys = OFF");
  for (const f of readdirSync("migrations").filter((f) => f < "0033").sort()) {
    db.exec(sql(f));
    db.prepare("INSERT INTO schema_migrations VALUES (?, 't')").run(f);
  }
  db.prepare("INSERT INTO investor (slug, display_name, enabled, created_at) VALUES ('a', 'A', 1, 't')").run();
  const kinds = ["signal", "cluster", "digest", "test", "investor", "stake"];
  const statuses = ["held", "sending", "sent", "logged", "failed"];
  const ins = db.prepare(
    `INSERT INTO notification_log (id, kind, issuer_cik, insiders_json, dedup_key, status, priority, digest, attempts, digested_in, payload_json, created_at, sent_at, error, f13_investor_id, f13_period)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  kinds.forEach((k, i) => {
    ins.run(10 + i * 3, k, `000000000${i}`, k === "cluster" ? '["a"]' : null, `key:${k}`, statuses[i % 5], i % 2, i % 2, i, i === 1 ? 10 : null, JSON.stringify({ title: k }), `2026-12-0${i + 1}T00:00:00Z`, i % 2 ? "2026-12-09T00:00:00Z" : null, i === 5 ? "HTTP 500" : null, i === 4 ? 1 : null, i === 4 ? "2026-09-30" : null);
  });
  const dump = () => db.prepare("SELECT * FROM notification_log ORDER BY id").all() as Record<string, unknown>[];
  const before = dump();
  expect(before).toHaveLength(6);

  migrate(db);

  const after = dump();
  expect(after.map((r) => [r.id, r.dedup_key, r.status])).toEqual(before.map((r) => [r.id, r.dedup_key, r.status]));
  expect(after).toEqual(before.map((r) => ({ ...r })));
  expect(db.prepare("SELECT count(*) FROM notification_log WHERE kind = 'f13'").pluck().get()).toBe(0);
  // Constraints survive the rebuild: unique dedup key, status check, both indexes.
  expect(() => ins.run(99, "signal", null, null, "key:signal", "held", 0, 0, 0, null, "{}", "t", null, null, null, null)).toThrow();
  expect(() => db.prepare("UPDATE notification_log SET status = 'x' WHERE id = 10").run()).toThrow();
  const idx = db.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'notification_log' AND name LIKE 'notification_log_%' ORDER BY name").pluck().all();
  expect(idx).toEqual(["notification_log_cluster", "notification_log_status"]);
  expect(db.pragma("foreign_key_check(notification_log)")).toEqual([]);
  // New rows keep counting from the old ids.
  const id = db.prepare("INSERT INTO notification_log (kind, dedup_key, status, payload_json, created_at) VALUES ('f13', 'f13:x', 'held', '{}', 't')").run().lastInsertRowid;
  expect(Number(id)).toBeGreaterThan(25);
});
