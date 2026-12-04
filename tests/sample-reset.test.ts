import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openDb } from "@/lib/db";
import { markSampleDb, resetSampleDb, isSampleDb } from "@/lib/sample-reset";
import { DEFAULT_FIXTURES, seedSample } from "@/lib/seed-sample";
import { seedDefaults } from "@/lib/signals/rules";

const TODAY = "2026-12-03";
let root: string;
let fixtures: string;
let dbPath: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "sp-reset-"));
  fixtures = join(root, "fixtures");
  mkdirSync(join(fixtures, "sample"), { recursive: true });
  mkdirSync(join(fixtures, "form4"), { recursive: true });
  cpSync(join(DEFAULT_FIXTURES, "sample", "manifest.json"), join(fixtures, "sample", "manifest.json"));
  cpSync(join(DEFAULT_FIXTURES, "form4"), join(fixtures, "form4"), { recursive: true });
  dbPath = join(root, "sample", "signalprism.db");
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const prices = (path: string) => {
  const db = openDb(path);
  const rows = db.prepare("SELECT avg_price FROM signal WHERE issuer_cik LIKE '%9000001' ORDER BY id").pluck().all();
  db.close();
  return rows;
};

describe("the sample database is rebuilt on every start", () => {
  it("seeding twice with changed fixtures gives the new values, not the old ones", () => {
    let db = openDb(dbPath);
    markSampleDb(db);
    seedDefaults(db);
    seedSample(db, TODAY, fixtures);
    db.close();
    const before = prices(dbPath);
    expect(before.length).toBeGreaterThan(0);

    // Change a synthetic fixture: every ACMR price line becomes 77.77.
    const file = join(fixtures, "form4", "synthetic_ceo_multi_p.xml");
    const xml = readFileSync(file, "utf8");
    expect(xml).toMatch(/<value>([\d.]+)<\/value>/);
    writeFileSync(file, xml.replace(/(<transactionPricePerShare>\s*<value>)[\d.]+/g, (_m, open: string) => `${open}77.77`));

    // Without a reset the seed is a no-op (filings exist): the stale values stay.
    db = openDb(dbPath);
    seedSample(db, TODAY, fixtures);
    db.close();
    expect(prices(dbPath)).toEqual(before);

    expect(resetSampleDb(dbPath, "mock")).toBe(true);
    expect(existsSync(dbPath)).toBe(false);
    db = openDb(dbPath);
    seedDefaults(db);
    seedSample(db, TODAY, fixtures);
    db.close();
    expect(prices(dbPath)).not.toEqual(before);
    expect(prices(dbPath)).toContain("77.77");
  });

  it("never resets in live mode, under a local folder, or a database that is not the sample's", () => {
    let db = openDb(dbPath);
    markSampleDb(db);
    db.close();
    expect(resetSampleDb(dbPath, "live")).toBe(false);
    expect(existsSync(dbPath)).toBe(true);

    const local = join(root, "local", "signalprism.db");
    openDb(local).close();
    expect(isSampleDb(local)).toBe(false);
    expect(resetSampleDb(local, "mock")).toBe(false);
    expect(existsSync(local)).toBe(true);

    // Outside a sample folder: an unmarked database with filings is kept, a marked or empty one is wiped.
    const other = join(root, "elsewhere", "signalprism.db");
    db = openDb(other);
    seedSample(db, TODAY, fixtures);
    db.close();
    expect(resetSampleDb(other, "mock")).toBe(false);
    expect(existsSync(other)).toBe(true);
    db = openDb(other);
    markSampleDb(db);
    db.close();
    expect(resetSampleDb(other, "mock")).toBe(true);
    expect(resetSampleDb(":memory:", "mock")).toBe(false);
  });
});
