import Database from "better-sqlite3";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { migrate } from "@/lib/db";

const sql = (name: string) => readFileSync(join(process.cwd(), "migrations", name), "utf8");

it("recomputes is_latest per investor across filers, and is idempotent", () => {
  const db = new Database(":memory:");
  migrate(db);
  db.prepare("INSERT INTO investor (slug, display_name, created_at) VALUES ('a', 'A', 't'), ('b', 'B', 't')").run();
  db.prepare("INSERT INTO investor_filer (investor_id, filer_cik) VALUES (1, 'F1'), (1, 'F2'), (2, 'F3'), (2, 'F4')").run();
  const put = db.prepare(
    "INSERT INTO f13_filing (accession_no, investor_id, filer_cik, period_of_report, filed_at, applied, is_latest, doc_url, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'u', 't')",
  );
  put.run("a-q1", 1, "F1", "2026-03-31", "2026-05-01", 1, 1); // old filer's Q1 stayed latest (the bug)
  put.run("a-q3", 1, "F2", "2026-09-30", "2026-11-14", 1, 1);
  put.run("b-1", 2, "F3", "2026-09-30", "2026-11-10", 1, 0); // same period, two filers: both latest
  put.run("b-2", 2, "F4", "2026-09-30", "2026-11-12", 1, 0);
  put.run("b-3", 2, "F4", "2026-06-30", "2026-08-12", 1, 1); // older, same filer: not latest
  put.run("b-4", 2, "F4", "2026-09-30", "2026-11-13", 0, 0); // not applied: never
  db.exec(sql(readdirSync("migrations").find((f) => f.startsWith("0024"))!));
  const latest = () => db.prepare("SELECT accession_no FROM f13_filing WHERE is_latest = 1 ORDER BY accession_no").pluck().all();
  expect(latest()).toEqual(["a-q3", "b-1", "b-2"]);
  db.exec(sql(readdirSync("migrations").find((f) => f.startsWith("0024"))!));
  expect(latest()).toEqual(["a-q3", "b-1", "b-2"]);
});
