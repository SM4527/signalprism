import Database from "better-sqlite3";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { migrate } from "@/lib/db";

const sql = (name: string) => readFileSync(join(process.cwd(), "migrations", name), "utf8");

describe("migration 0011", () => {
  it("applies on a fresh database and creates the four tables", () => {
    const db = new Database(":memory:");
    migrate(db);
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").pluck().all() as string[];
    for (const t of ["enrichment", "price_bar", "price_fetch", "company_facts_cache"]) expect(tables).toContain(t);
  });

  it("applies on top of 0010", () => {
    const db = new Database(":memory:");
    for (const f of readdirSync("migrations").filter((f) => f < "0011").sort()) db.exec(sql(f));
    db.exec(sql("0011_enrichment.sql"));
    expect(db.prepare("SELECT count(*) FROM price_bar").pluck().get()).toBe(0);
  });

  it("enrichment: one row per signal, a valid status, an eps basis of diluted or basic", () => {
    const db = new Database(":memory:");
    migrate(db);
    db.pragma("foreign_keys = OFF"); // no signal rows needed to check the constraints
    const ins = db.prepare("INSERT INTO enrichment (signal_id, cik, as_of, status, eps_basis) VALUES (?, '1', '2026-12-03', ?, ?)");
    ins.run(1, "ok", "diluted");
    expect(() => ins.run(1, "ok", null)).toThrow(/UNIQUE/);
    expect(() => ins.run(2, "weird", null)).toThrow(/CHECK/);
    expect(() => ins.run(3, "ok", "derived")).toThrow(/CHECK/);
  });

  it("price_bar is unique per ticker and date", () => {
    const db = new Database(":memory:");
    migrate(db);
    const ins = db.prepare("INSERT INTO price_bar VALUES ('ACMR', '2026-12-02', '1', '1', 'mock')");
    ins.run();
    expect(() => ins.run()).toThrow(/UNIQUE|PRIMARY/);
  });
});
