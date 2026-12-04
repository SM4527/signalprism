import Database from "better-sqlite3";
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { migrate, openDb } from "@/lib/db";
import { ingestFiling } from "@/lib/ingest";
import { buildTicker } from "@/lib/mcp/build";
import { resolveCompany } from "@/lib/queries/companies";
import { removeTickers } from "@/lib/watchlist/watch";
import { upsertCompany } from "@/lib/store/companies";
import { input } from "./signals/helpers";

const NOW = new Date("2026-11-26T12:00:00Z");
const CIK = "0009000001";

describe("removing a company from the watch list", () => {
  it("keeps the row, inactive, with its signals", () => {
    const db = openDb(":memory:");
    upsertCompany(db, { cik: CIK, ticker: "ACMR", name: "Acme", source: "in_manual" }, "2026-01-01");
    ingestFiling(db, input("synthetic_ceo_multi_p.xml", "A-1", "2026-11-06"));
    expect(removeTickers(db, ["ACMR"]).done).toEqual(["ACMR"]);
    expect(db.prepare("SELECT active, in_manual, in_direct, in_funds FROM company WHERE cik = ?").get(CIK)).toEqual({ active: 0, in_manual: 0, in_direct: 0, in_funds: 0 });
    expect(db.prepare("SELECT count(*) FROM signal").pluck().get()).toBeGreaterThan(0);
    expect(resolveCompany(db, "ACMR")?.cik).toBe(CIK); // still resolves: it has signals
  });
});

function upTo0015() {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = OFF");
  for (const f of readdirSync("migrations").filter((f) => f < "0016").sort()) db.exec(readFileSync(`migrations/${f}`, "utf8"));
  const put = db.prepare("INSERT INTO filing (accession_no, form_type, issuer_cik, ticker, filed_at) VALUES (?, '4', ?, ?, ?)");
  put.run("a-1", "0001199004", "FMN", "2026-10-01");
  put.run("a-2", "0001199004", "FMN", "2026-11-01");
  put.run("b-1", "0001774342", "NONE", "2026-10-15"); // a fund whose filings carry no symbol
  put.run("c-1", "0000000003", null, "2026-10-20");   // no ticker anywhere
  put.run("d-1", "0000000004", "KEEP", "2026-10-20"); // already has a company row
  db.prepare("INSERT INTO reporting_owner (id, filing_id, owner_name, role) VALUES (1, 1, 'Ann', 'CEO')").run();
  db.prepare("INSERT INTO signal (filing_id, owner_id, issuer_cik, txn_date, shares, value, avg_price, lag_days) VALUES (2, 1, '0001199004', '2026-11-01', '1', '1', '1', 0)").run();
  db.prepare("INSERT INTO signal (filing_id, owner_id, issuer_cik, txn_date, shares, value, avg_price, lag_days) VALUES (3, 1, '0001774342', '2026-10-15', '1', '1', '1', 0)").run();
  const map = db.prepare("INSERT INTO ticker_map (cik, ticker, name, updated_at) VALUES (?, ?, ?, '2026-11-01')");
  map.run("0001199004", "FMN", "Fund M N");
  map.run("0001774342", "NMCO", "N M Co Fund");
  db.prepare("INSERT INTO company (cik, ticker, name, active, added_at) VALUES ('0000000004', 'KEEP', 'Kept', 1, '2026-01-01')").run();
  return db;
}

describe("migration 0016", () => {
  it("recreates missing company rows from ticker_map or the latest filing: inactive, no sources, nothing for CIKs with no ticker", () => {
    const db = upTo0015();
    db.exec(readFileSync("migrations/0016_restore_company_rows.sql", "utf8"));
    const row = (cik: string) => db.prepare("SELECT ticker, name, in_direct, in_funds, in_manual, active, added_at FROM company WHERE cik = ?").get(cik);
    expect(row("0001199004")).toEqual({ ticker: "FMN", name: "Fund M N", in_direct: 0, in_funds: 0, in_manual: 0, active: 0, added_at: "2026-10-01" });
    expect(row("0001774342")).toMatchObject({ ticker: "NMCO", name: "N M Co Fund", active: 0 });
    expect(row("0000000003")).toBeUndefined();
    expect(row("0000000004")).toMatchObject({ ticker: "KEEP", name: "Kept", active: 1 }); // untouched
    // Idempotent.
    db.exec(readFileSync("migrations/0016_restore_company_rows.sql", "utf8"));
    expect(db.prepare("SELECT count(*) FROM company").pluck().get()).toBe(3);
  });

  it("falls back to the latest filing's ticker when ticker_map has none, and runs in a normal migrate()", () => {
    const db = upTo0015();
    db.prepare("DELETE FROM ticker_map").run();
    db.exec(readFileSync("migrations/0016_restore_company_rows.sql", "utf8"));
    expect(db.prepare("SELECT ticker, name FROM company WHERE cik = '0001199004'").get()).toEqual({ ticker: "FMN", name: null });
    expect(db.prepare("SELECT count(*) FROM company WHERE cik = '0001774342'").pluck().get()).toBe(0); // "NONE" is not a ticker

    const fresh = new Database(":memory:");
    migrate(fresh);
    expect(fresh.prepare("SELECT count(*) FROM schema_migrations WHERE name LIKE '0016%'").pluck().get()).toBe(1);
  });
});

describe("an issuer with signals and no company row", () => {
  function orphaned() {
    const db = openDb(":memory:");
    upsertCompany(db, { cik: CIK, ticker: "ACMR", name: "Acme", source: "in_manual" }, "2026-01-01");
    ingestFiling(db, input("synthetic_ceo_multi_p.xml", "A-1", "2026-11-06"));
    db.prepare("INSERT INTO ticker_map (cik, ticker, name, updated_at) VALUES (?, 'ACMR', 'Acme Robotics Corp', '2026-11-01')").run(CIK);
    db.prepare("INSERT INTO ticker_map (cik, ticker, name, updated_at) VALUES (?, 'ACMRF', 'Acme Robotics Corp', '2026-11-01')").run(CIK);
    db.prepare("DELETE FROM company").run();
    return db;
  }

  it("resolves by the filing's ticker, by its ticker_map entries, and the MCP builder answers", () => {
    const db = orphaned();
    expect(db.prepare("SELECT count(*) FROM company").pluck().get()).toBe(0);
    for (const sym of ["ACMR", "acmr", "ACMRF"]) {
      const c = resolveCompany(db, sym);
      expect(c, sym).toMatchObject({ cik: CIK, ticker: sym.toUpperCase(), name: "Acme Robotics Corp", inDirect: false, inManual: false });
      expect(c!.signalCount).toBeGreaterThan(0);
    }
    const t = buildTicker(db, "ACMR", NOW)!;
    expect(t).toMatchObject({ ticker: "ACMR", company: "Acme Robotics Corp", held_via: null });
    expect(t.signals.length).toBeGreaterThan(0);
  });

  it("works when ticker_map has nothing either, and unknown symbols still 404", () => {
    const db = orphaned();
    db.prepare("DELETE FROM ticker_map").run();
    expect(resolveCompany(db, "ACMR")).toMatchObject({ cik: CIK, ticker: "ACMR", name: null });
    expect(buildTicker(db, "ACMR", NOW)?.company).toBeNull();
    expect(resolveCompany(db, "NOPE")).toBeNull();
    expect(buildTicker(db, "NOPE", NOW)).toBeNull();
    db.prepare("INSERT INTO ticker_map (cik, ticker, name, updated_at) VALUES ('0000000777', 'GONE', 'x', '2026-11-01')").run();
    expect(resolveCompany(db, "GONE")).toBeNull(); // mapped, but no company and no signals
  });

  it("the Ticker page and the MCP route use the same resolver and need no company row of their own", () => {
    expect(readFileSync("src/lib/mcp/build.ts", "utf8")).toMatch(/resolveCompany\(db, symbol\)/);
    expect(readFileSync("src/app/ticker/[ticker]/page.tsx", "utf8")).toMatch(/resolveCompany\(db, ticker\)/);
  });
});
