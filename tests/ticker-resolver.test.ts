import Database from "better-sqlite3";
import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { migrate, openDb } from "@/lib/db";
import { resolveCompany } from "@/lib/queries/companies";
import { buildTicker } from "@/lib/mcp/build";
import { ingestFiling } from "@/lib/ingest";
import { seedSample } from "@/lib/seed-sample";
import { input } from "./signals/helpers";

const NOW = new Date("2026-11-26T12:00:00Z");
const CIK = "0009000001"; // synthetic_ceo_multi_p.xml: filed under ACMR

/** A database upgraded through migration 0014 and later, with ticker_exchange EMPTY (as on an upgraded personal stack). */
function upgraded() {
  const db = new Database(":memory:");
  for (const f of readdirSync("migrations").filter((f) => f < "0014").sort()) db.exec(readFileSync(`migrations/${f}`, "utf8"));
  db.exec("CREATE TABLE schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)");
  for (const f of readdirSync("migrations").filter((f) => f < "0014")) db.prepare("INSERT INTO schema_migrations VALUES (?, 'x')").run(f);
  migrate(db); // applies 0014 and 0015 on top
  db.pragma("foreign_keys = ON");
  expect(db.prepare("SELECT count(*) FROM ticker_exchange").pluck().get()).toBe(0);
  return db;
}

const watch = (db: Database.Database, cik: string, ticker: string, active = 1) =>
  db.prepare("INSERT INTO company (cik, ticker, name, in_direct, active, added_at) VALUES (?, ?, ?, ?, ?, '2026-01-01')").run(cik, ticker, `${ticker} Inc`, active, active, );
const map = (db: Database.Database, cik: string, ...tickers: string[]) =>
  tickers.forEach((t) => db.prepare("INSERT INTO ticker_map (cik, ticker, name, updated_at) VALUES (?, ?, 'x', '2026-11-01')").run(cik, t));

describe("one ticker resolver, independent of ticker_exchange (empty here)", () => {
  it("a company with signals that has left the watch list still resolves (FMN-like fund)", () => {
    const db = upgraded();
    watch(db, CIK, "ACMR");
    ingestFiling(db, input("synthetic_ceo_multi_p.xml", "A-1", "2026-11-06"));
    db.prepare("UPDATE filing SET ticker = 'FMN'").run();
    db.prepare("UPDATE company SET active = 0, in_direct = 0").run(); // dropped by a later FolioPrism refresh
    expect(resolveCompany(db, "FMN")?.cik).toBe(CIK);
    expect(resolveCompany(db, "fmn")?.cik).toBe(CIK);
    const t = buildTicker(db, "FMN", NOW)!;
    expect(t).not.toBeNull();
    expect(t.signals.length).toBeGreaterThan(0);
  });

  it("a watched company resolves case-insensitively (TEAM-like)", () => {
    const db = upgraded();
    watch(db, CIK, "TEAM");
    expect(resolveCompany(db, "team")?.ticker).toBe("TEAM");
    expect(buildTicker(db, "TEAM", NOW)?.ticker).toBe("TEAM");
  });

  it("an issuer with two tickers resolves by either, watched or not (TSM / TSMWF-like)", () => {
    const db = upgraded();
    watch(db, CIK, "TSMWF");
    map(db, CIK, "TSM", "TSMWF");
    expect(resolveCompany(db, "TSMWF")?.cik).toBe(CIK);
    expect(resolveCompany(db, "TSM")?.cik).toBe(CIK); // via ticker_map
    expect(buildTicker(db, "TSM", NOW)?.ticker).toBe("TSMWF");

    // The Form 4 was filed under the OTC line, the company left the watch list: both still resolve through the signal.
    ingestFiling(db, input("synthetic_ceo_multi_p.xml", "A-2", "2026-11-06"));
    db.prepare("UPDATE filing SET ticker = 'TSMWF'").run();
    db.prepare("UPDATE company SET active = 0").run();
    expect(resolveCompany(db, "TSMWF")?.cik).toBe(CIK);
  });

  it("unknown tickers are still null (404): none, a stale map entry of an unwatched issuer with no signals, an empty string", () => {
    const db = upgraded();
    watch(db, CIK, "ACMR");
    map(db, "0000000777", "GONE"); // in the map, not watched, no signals
    expect(resolveCompany(db, "NOPE")).toBeNull();
    expect(resolveCompany(db, "GONE")).toBeNull();
    expect(resolveCompany(db, "  ")).toBeNull();
    expect(buildTicker(db, "NOPE", NOW)).toBeNull();
  });

  it("an unwatched fund-like company whose filings carry no ticker resolves by the company's own ticker, or a ticker_map entry", () => {
    for (const noTicker of [null, "NONE"]) {
      const db = upgraded();
      watch(db, CIK, "FMN", 0);
      map(db, CIK, "FMN", "FMN-X");
      ingestFiling(db, input("synthetic_ceo_multi_p.xml", "A-9", "2026-11-06"));
      db.prepare("UPDATE filing SET ticker = ?").run(noTicker);
      db.prepare("UPDATE company SET active = 0, in_direct = 0, in_funds = 0, in_manual = 0").run();
      expect(resolveCompany(db, "FMN")?.cik, String(noTicker)).toBe(CIK);
      expect(resolveCompany(db, "fmn")?.cik).toBe(CIK);
      expect(resolveCompany(db, "FMN-X")?.cik).toBe(CIK); // via ticker_map
      expect(buildTicker(db, "FMN", NOW)?.signals.length).toBeGreaterThan(0);
      expect(resolveCompany(db, "NOPE")).toBeNull();
    }
  });

  it("an unwatched company with no signal does not resolve by its own ticker or a ticker_map entry", () => {
    const db = upgraded();
    watch(db, CIK, "OLDX", 0);
    map(db, CIK, "OLDX", "OLDX-B");
    expect(resolveCompany(db, "OLDX-B")).toBeNull();
  });

  it("an unwatched company with no signal does not resolve by its own ticker", () => {
    const db = upgraded();
    watch(db, CIK, "OLDX", 0);
    expect(resolveCompany(db, "OLDX")).toBeNull();
  });

  it("treats BRK.B and BRK-B alike", () => {
    const db = upgraded();
    watch(db, CIK, "BRK-B");
    expect(resolveCompany(db, "BRK.B")?.ticker).toBe("BRK-B");
  });
});

describe("the Ticker page and /api/mcp/ticker share the resolver", () => {
  it("both call resolveCompany and neither filters on the watch list itself", () => {
    expect(readFileSync("src/lib/mcp/build.ts", "utf8")).toMatch(/resolveCompany\(db, symbol\)/);
    expect(readFileSync("src/app/ticker/[ticker]/page.tsx", "utf8")).toMatch(/resolveCompany\(db, ticker\)/);
  });
});

describe("the sample seed", () => {
  it("still resolves ACMR, with its signals", () => {
    const db = openDb(":memory:");
    seedSample(db, "2026-12-03");
    expect(resolveCompany(db, "ACMR")?.name).toBeTruthy();
    expect(buildTicker(db, "ACMR", new Date("2026-12-03T15:00:00Z"))?.signals.length).toBeGreaterThan(0);
    expect(resolveCompany(db, "NOPE")).toBeNull();
  });
});
