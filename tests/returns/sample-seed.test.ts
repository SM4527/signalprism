import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { openDb } from "@/lib/db";
import { MockPriceProvider } from "@/lib/enrich/mock-price-provider";
import { allLiveSignals } from "@/lib/queries/signals";
import { scoreCheck } from "@/lib/returns/score-check";
import { seedSampleReturns } from "@/lib/returns/seed";
import { DEFAULT_FIXTURES, sampleBuyAnchors, seedSample } from "@/lib/seed-sample";
import { daysBetween } from "@/lib/enrich/metric";
import { seedDefaults } from "@/lib/signals/rules";

const TODAY = "2026-12-06";
const AGED = ["9999999999-26-000021", "9999999999-26-000022", "9999999999-26-000023", "9999999999-26-000024"];

/** A copy of the fixtures with the four aged filings left out of the manifest. */
const tmp = mkdtempSync(join(tmpdir(), "sp-fixtures-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));
cpSync(DEFAULT_FIXTURES, tmp, { recursive: true });
const manifest = JSON.parse(readFileSync(join(tmp, "sample", "manifest.json"), "utf8")) as { accession: string }[];
writeFileSync(join(tmp, "sample", "manifest.json"), JSON.stringify(manifest.filter((e) => !AGED.includes(e.accession))));

function seed(fixtures: string) {
  const db = openDb(":memory:");
  seedDefaults(db);
  seedSample(db, TODAY, fixtures);
  return db;
}
const withAged = seed(DEFAULT_FIXTURES);
const without = seed(tmp);

const byAccession = (db: ReturnType<typeof seed>) =>
  new Map(
    (db.prepare(
      `SELECT f.accession_no AS acc, s.score, s.score_parts_json AS parts, s.round_trip, s.plan_kind, s.late, s.new_position, s.superseded_by_filing_id IS NOT NULL AS superseded
       FROM signal s JOIN filing f ON f.id = s.filing_id ORDER BY f.accession_no, s.id`,
    ).all() as { acc: string }[]).map((r) => [`${r.acc}`, r]),
  );

describe("the four aged filings", () => {
  it("add exactly four signals and change nothing else: scores, first-buy flags, badges and clusters are as before", () => {
    const a = byAccession(withAged);
    const b = byAccession(without);
    expect(a.size).toBe(b.size + AGED.length);
    for (const acc of AGED) expect(a.has(acc)).toBe(true);
    for (const [acc, row] of b) expect(a.get(acc), acc).toEqual(row);
    const clusters = (db: ReturnType<typeof seed>) =>
      db.prepare("SELECT issuer_cik, window_start, window_end, insider_count, total_value FROM cluster ORDER BY issuer_cik, window_start").all();
    expect(clusters(withAged)).toEqual(clusters(without));
    expect(clusters(withAged)).toHaveLength(1);
  });

  it("do not move the price scaling of the existing signals", () => {
    expect(sampleBuyAnchors(TODAY, DEFAULT_FIXTURES)).toEqual(sampleBuyAnchors(TODAY, tmp));
  });

  it("are filed 100-140 days before the seed date, on weekdays, at three or more different ages", () => {
    const rows = withAged.prepare("SELECT f.accession_no AS acc, f.filed_at FROM filing f WHERE f.accession_no IN (?, ?, ?, ?) ORDER BY f.accession_no").all(...AGED) as { acc: string; filed_at: string }[];
    const ages = rows.map((r) => daysBetween(r.filed_at, TODAY));
    expect(ages[0]).toBeGreaterThanOrEqual(105);
    expect(ages[0]).toBeLessThanOrEqual(111);
    for (const age of ages) {
      expect(age).toBeGreaterThanOrEqual(100);
      expect(age).toBeLessThanOrEqual(140);
    }
    expect(new Set(ages).size).toBeGreaterThanOrEqual(3);
    for (const r of rows) expect([0, 6]).not.toContain(new Date(`${r.filed_at}T00:00:00Z`).getUTCDay());
  });

  it("are historical: nothing would be sent for them", () => {
    const sent = withAged.prepare("SELECT count(*) FROM notification_log n JOIN signal s ON s.id = n.signal_id JOIN filing f ON f.id = s.filing_id WHERE f.accession_no IN (?, ?, ?, ?)").pluck().get(...AGED);
    expect(sent).toBe(0);
  });
});

describe("the fourth aged filing (JNPR)", () => {
  it("has no other signal at its issuer within 45 days of its filing date, in either direction", () => {
    const [jn] = withAged.prepare("SELECT f.filed_at, s.issuer_cik AS cik FROM filing f JOIN signal s ON s.filing_id = f.id WHERE f.accession_no = ?").all(AGED[3]) as { filed_at: string; cik: string }[];
    expect(jn).toBeDefined();
    const others = withAged
      .prepare("SELECT f.filed_at FROM signal s JOIN filing f ON f.id = s.filing_id WHERE s.issuer_cik = ? AND f.accession_no != ?")
      .all(jn.cik, AGED[3]) as { filed_at: string }[];
    for (const o of others) expect(Math.abs(daysBetween(o.filed_at, jn.filed_at)), o.filed_at).toBeGreaterThan(45);
  });

  it("is a different issuer from the other aged filings, so no aged pair can form a cluster", () => {
    const ciks = withAged.prepare(`SELECT s.issuer_cik FROM signal s JOIN filing f ON f.id = s.filing_id WHERE f.accession_no IN (?, ?, ?, ?)`).pluck().all(...AGED);
    expect(new Set(ciks).size).toBe(AGED.length);
  });
});

describe("returns on the sample", () => {
  const now = new Date(`${TODAY}T15:00:00Z`);
  const prices = new MockPriceProvider({ today: TODAY, anchors: sampleBuyAnchors(TODAY) });
  const rows = async () => {
    await seedSampleReturns(withAged, prices, now, [30, 90], "SPY");
    return withAged
      .prepare(
        `SELECT f.accession_no AS acc, sr.signal_id, sr.horizon_days AS h, sr.status, sr.reason, sr.ticker, sr.base_date, sr.price_date, sr.target_date
         FROM signal_return sr JOIN signal s ON s.id = sr.signal_id JOIN filing f ON f.id = s.filing_id ORDER BY f.filed_at, sr.signal_id, sr.horizon_days`,
      )
      .all() as { acc: string; signal_id: number; h: number; status: string; reason: string | null; ticker: string | null; base_date: string | null; price_date: string | null; target_date: string | null }[];
  };

  it("shows ok at both horizons for the aged signals, ACMR included", async () => {
    const all = await rows();
    for (const acc of AGED) expect(all.filter((r) => r.acc === acc).map((r) => r.status), acc).toEqual(["ok", "ok"]);
    expect(all.find((r) => r.acc === AGED[0])!.ticker).toBe("ACMR");
  });

  it("shows ok, pending and unavailable rows at both horizons", async () => {
    const all = await rows();
    for (const h of [30, 90]) {
      for (const status of ["ok", "pending", "unavailable"]) expect(all.some((r) => r.h === h && r.status === status), `${status} at ${h}`).toBe(true);
    }
    expect(all.some((r) => r.reason === "not_found")).toBe(true);
    expect(all.some((r) => r.reason === "no_price_ticker")).toBe(true);
    expect(all.some((r) => r.status === "ok" && r.h === 30) && all.some((r) => r.status === "pending" && r.h === 90)).toBe(true);
  });

  it("gives no row to round-trip, plan-purchase or superseded signals", async () => {
    await rows();
    const stray = withAged
      .prepare("SELECT count(*) FROM signal_return sr JOIN signal s ON s.id = sr.signal_id WHERE s.round_trip = 1 OR s.plan_kind IS NOT NULL OR s.superseded_by_filing_id IS NOT NULL")
      .pluck()
      .get();
    expect(stray).toBe(0);
    expect(withAged.prepare("SELECT count(*) FROM signal WHERE round_trip = 1 OR plan_kind IS NOT NULL").pluck().get()).toBeGreaterThan(0);
  });

  it("covers the oldest base date with a margin: the series start at least 10 trading days before it and run past every price date", async () => {
    const all = await rows();
    for (const t of ["SPY", "ACMR", "BFLD", "DNMF", "JNPR"]) {
      const bars = await prices.dailyCloses(t, "2000-01-01", "2100-01-01");
      for (const r of all.filter((x) => AGED.includes(x.acc) && x.base_date)) {
        const i = bars.findIndex((b) => b.date === r.base_date);
        expect(i, `${t} ${r.base_date}`).toBeGreaterThanOrEqual(10);
        expect(bars.at(-1)!.date >= r.price_date!, `${t} ${r.price_date}`).toBe(true);
      }
    }
  });

  it("gives the Score check All row at least 10 ok signals at 30 days, so it shows numbers", async () => {
    await rows();
    const all = scoreCheck(allLiveSignals(withAged)).find((g) => g.label === "All")!;
    expect(all.cells[30].n).toBeGreaterThanOrEqual(10);
    expect(all.cells[30].tooFew).toBe(false);
    expect(all.cells[30].median).not.toBeNull();
  });
});
