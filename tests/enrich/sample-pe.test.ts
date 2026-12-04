import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "@/lib/config";
import { openDb } from "@/lib/db";
import { buildEnricher } from "@/lib/enrich/providers";
import { seedSampleEnriched } from "@/lib/seed-sample";
import { seedDefaults } from "@/lib/signals/rules";

const NOW = new Date("2026-12-03T15:00:00Z");
const SAMPLE_CIKS = /^00090000(0[1-9]|1[0-2])$/;

beforeEach(() => void vi.spyOn(console, "log").mockImplementation(() => undefined));
afterEach(() => vi.restoreAllMocks());

describe("sample valuations are plausible", () => {
  it("every fully enriched sample signal has 5 < P/E < 40, and P/E at the insider's price is near P/E now", async () => {
    vi.stubGlobal("fetch", vi.fn());
    const db = openDb(":memory:");
    seedDefaults(db);
    const enricher = buildEnricher(db, loadConfig({ ENRICH_PRICE_WINDOW_DAYS: "400" }), null, "http://127.0.0.1:1", NOW)!;
    await seedSampleEnriched(db, "2026-12-03", enricher);
    const rows = db
      .prepare(
        `SELECT e.ticker, e.cik, e.pe_ttm, e.pe_at_insider_price, e.status FROM enrichment e JOIN signal s ON s.id = e.signal_id
         WHERE s.superseded_by_filing_id IS NULL ORDER BY e.ticker`,
      )
      .all() as { ticker: string; cik: string; pe_ttm: string | null; pe_at_insider_price: string | null; status: string }[];
    const full = rows.filter((r) => r.status === "ok" && SAMPLE_CIKS.test(r.cik));
    expect(full.length).toBeGreaterThan(5);
    for (const r of full) {
      expect(Number(r.pe_ttm), r.ticker).toBeGreaterThan(5);
      expect(Number(r.pe_ttm), r.ticker).toBeLessThan(40);
    }
    // A varied spread, not one number.
    const byTicker = new Map(full.map((r) => [r.ticker, Number(r.pe_ttm)]));
    expect([...byTicker.keys()]).toEqual(expect.arrayContaining(["ACMR", "HLFD", "HLFN", "IRBR"]));
    expect(new Set([...byTicker.values()].map((v) => Math.round(v))).size).toBeGreaterThanOrEqual(6);
    // The ticker page shows the newest signal's card: its two P/Es are within 25% of each other.
    const newest = db
      .prepare(
        `SELECT e.ticker, e.pe_ttm, e.pe_at_insider_price FROM enrichment e JOIN signal s ON s.id = e.signal_id JOIN filing f ON f.id = s.filing_id
         WHERE s.superseded_by_filing_id IS NULL AND e.status = 'ok' ORDER BY f.filed_at DESC, s.id DESC`,
      )
      .all() as { ticker: string; pe_ttm: string; pe_at_insider_price: string }[];
    const seen = new Set<string>();
    for (const r of newest) {
      if (seen.has(r.ticker) || !byTicker.has(r.ticker)) continue;
      seen.add(r.ticker);
      const ratio = Number(r.pe_at_insider_price) / Number(r.pe_ttm);
      expect(ratio, r.ticker).toBeGreaterThan(0.75);
      expect(ratio, r.ticker).toBeLessThan(1.25);
    }
    expect(seen.size).toBe(byTicker.size);
    vi.unstubAllGlobals();
  });
});
