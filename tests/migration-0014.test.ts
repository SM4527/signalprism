import Database from "better-sqlite3";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { migrate } from "@/lib/db";

const sql = (name: string) => readFileSync(join(process.cwd(), "migrations", name), "utf8");

it("applies on a fresh database", () => {
  const db = new Database(":memory:");
  migrate(db);
  const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").pluck().all() as string[];
  for (const t of ["company_facts_absent", "ticker_exchange"]) expect(tables).toContain(t);
});

it("remembers CIKs that failed on a companyfacts 404 and drops those rows and the plan buys' rows, keeping the rest", () => {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = OFF"); // only the columns the migration reads are filled in
  for (const f of readdirSync("migrations").filter((f) => f < "0014").sort()) db.exec(sql(f));
  db.exec(`
    INSERT INTO company (cik, ticker, name, active, added_at) VALUES ('1', 'AAA', 'A', 1, '2026-01-01');
    INSERT INTO filing (id, accession_no, form_type, issuer_cik, filed_at) VALUES (1, 'x-1', '4', '1', '2026-11-01');
    INSERT INTO reporting_owner (id, filing_id, owner_name, role) VALUES (1, 1, 'Ann', 'CEO');
    INSERT INTO signal (id, filing_id, owner_id, issuer_cik, txn_date, shares, value, avg_price, lag_days, plan_kind) VALUES
      (1, 1, 1, '1', '2026-11-01', '1', '1', '1', 0, NULL),
      (2, 2, 1, '1', '2026-11-01', '1', '1', '1', 0, NULL),
      (3, 3, 1, '1', '2026-11-01', '1', '1', '1', 0, NULL),
      (4, 4, 1, '1', '2026-11-01', '1', '1', '1', 0, 'espp');
    INSERT INTO enrichment (signal_id, cik, as_of, status, error) VALUES
      (1, '1', '2026-11-02T00:00:00Z', 'failed', 'facts:SecHttpError:404'),
      (2, '2', '2026-11-03T00:00:00Z', 'partial', 'facts:SecHttpError:404; price:PriceProviderError:not_found'),
      (3, '3', '2026-11-03T00:00:00Z', 'failed', 'facts:SecHttpError:500'),
      (4, '1', '2026-11-03T00:00:00Z', 'ok', NULL);`);
  db.exec(sql("0014_v031.sql"));
  expect(db.prepare("SELECT cik, checked_at FROM company_facts_absent ORDER BY cik").all()).toEqual([
    { cik: "1", checked_at: "2026-11-02T00:00:00Z" },
    { cik: "2", checked_at: "2026-11-03T00:00:00Z" },
  ]);
  expect(db.prepare("SELECT signal_id FROM enrichment").pluck().all()).toEqual([3]); // the 500 stays; plan buy dropped
});
