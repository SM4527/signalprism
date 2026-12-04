import Database from "better-sqlite3";
import { expect, it } from "vitest";
import { migrate } from "@/lib/db";
import { normalizeRatioStrings } from "@/lib/migrations-code";

function seeded() {
  const db = new Database(":memory:");
  migrate(db);
  db.pragma("foreign_keys = OFF"); // only the enrichment columns matter here
  const ins = db.prepare(
    "INSERT INTO enrichment (signal_id, cik, as_of, status, close, pe_ttm, pe_at_insider_price, pb, pct_vs_dma, pos_52w) VALUES (?, '1', '2026-12-03', 'ok', ?, ?, ?, ?, ?, ?)",
  );
  ins.run(1, "10", "12", "12.5", "1", "-7.8", "100");
  ins.run(2, null, null, null, null, null, null);
  ins.run(3, "9.5", "5.8824", "0.5", "10.0000", "0", "62.125");
  return db;
}
const row = (db: Database.Database, id: number) => db.prepare("SELECT close, pe_ttm, pe_at_insider_price, pb, pct_vs_dma, pos_52w FROM enrichment WHERE signal_id = ?").get(id);

it("rewrites ratio and percentage strings to 4 decimals, leaves NULLs and non-ratio columns, and is idempotent", () => {
  const db = seeded();
  expect(normalizeRatioStrings(db)).toBe(8);
  expect(row(db, 1)).toEqual({ close: "10", pe_ttm: "12.0000", pe_at_insider_price: "12.5000", pb: "1.0000", pct_vs_dma: "-7.8000", pos_52w: "100.0000" });
  expect(row(db, 2)).toEqual({ close: null, pe_ttm: null, pe_at_insider_price: null, pb: null, pct_vs_dma: null, pos_52w: null });
  expect(row(db, 3)).toEqual({ close: "9.5", pe_ttm: "5.8824", pe_at_insider_price: "0.5000", pb: "10.0000", pct_vs_dma: "0.0000", pos_52w: "62.1250" });
  expect(normalizeRatioStrings(db)).toBe(0);
});

it("runs as part of migration 0015, in its transaction, and not again once recorded", () => {
  const db = seeded();
  db.prepare("DELETE FROM schema_migrations WHERE name = '0015_enrichment_ratio_4dp.sql'").run();
  migrate(db);
  expect(row(db, 1)).toMatchObject({ pe_ttm: "12.0000", pb: "1.0000" });
  db.prepare("UPDATE enrichment SET pe_ttm = '7' WHERE signal_id = 1").run();
  migrate(db);
  expect(row(db, 1)).toMatchObject({ pe_ttm: "7" });
});
