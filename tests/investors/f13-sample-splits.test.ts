import { renderToStaticMarkup } from "react-dom/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import InvestorPage from "@/app/investors/[slug]/page";
import StatusPage from "@/app/status/page";
import TickerPage from "@/app/ticker/[ticker]/page";
import { seedSampleSplitsFilings } from "@/lib/seed-sample";
import { f13Wave, pageChanges, waveRows } from "@/lib/queries/f13-changes";
import { seedInvestorRouteDb } from "../mcp/helpers";

vi.mock("next/navigation", async (orig) => ({ ...(await orig<typeof import("next/navigation")>()), useRouter: () => ({ refresh() {}, push() {} }) }));
vi.mock("next/headers", () => ({ cookies: async () => ({ get: () => undefined }) }));

const html = async (page: unknown, props: unknown) => renderToStaticMarkup(await (page as (p: unknown) => Promise<React.ReactElement>)(props));
const sp = (q: Record<string, string> = {}, params: Record<string, string> = {}) => ({ searchParams: Promise.resolve(q), params: Promise.resolve(params) });

let db: Awaited<ReturnType<typeof seedInvestorRouteDb>>;
beforeAll(async () => {
  // The sample's quarters follow today's date: pin it so the 2026 quarters hold on any day.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-18T12:00:00Z"));
  (globalThis as { __signalprismDb?: unknown }).__signalprismDb = undefined;
  db = await seedInvestorRouteDb();
});
afterAll(() => vi.useRealTimers());
const id = () => db.prepare("SELECT id FROM investor WHERE slug = 'sample-splits'").pluck().get() as number;
const quarters = () => db.prepare("SELECT period FROM f13_period WHERE investor_id = ? ORDER BY period").pluck().all(id()) as string[];

describe("the synthetic sample-splits investor (B5b)", () => {
  it("is seeded with three adjacent quarters, all complete and final except the first (no earlier 13F)", () => {
    const rows = db.prepare("SELECT status, diff_final AS final FROM f13_period WHERE investor_id = ? ORDER BY period").all(id());
    expect(rows).toEqual([{ status: "no_previous", final: 0 }, { status: "complete", final: 1 }, { status: "complete", final: 1 }]);
    expect(db.prepare("SELECT count(*) FROM notification_log WHERE kind = 'f13'").pluck().get()).toBe(0); // mock: nothing queued
  });

  it("seeding again does nothing", () => {
    const before = db.prepare("SELECT count(*) FROM f13_filing").pluck().get();
    expect(seedSampleSplitsFilings(db, new Date().toISOString().slice(0, 10))).toBe(0);
    expect(db.prepare("SELECT count(*) FROM f13_filing").pluck().get()).toBe(before);
  });

  it("the middle quarter shows every note: 10-for-1, reverse split with a new CUSIP, a CUSIP pair by name, an excluded issuer, a price-only split note", () => {
    const c = pageChanges(db, id(), quarters()[1], undefined)!;
    const by = (name: string) => c.items.find((i) => i.name.startsWith(name))!;
    expect(by("SPLITTER ONE")).toMatchObject({ kind: "unchanged", splitRatio: "10-for-1", note: null });
    expect(by("REVERSE ROCK")).toMatchObject({ kind: "unchanged", splitRatio: "1-for-20", note: "CUSIP changed" });
    expect(by("REVERSE ROCK").previousCusip).not.toBeNull();
    expect(by("NAMEPAIR")).toMatchObject({ kind: "added", sharesChangePct: "10.0000", note: "CUSIP changed", splitRatio: null });
    expect(by("VANTAGE PINE")).toMatchObject({ kind: "added", excluded: true, ticker: null });
    expect(by("PRICEMOVE")).toMatchObject({ kind: "trimmed", splitRatio: null });
    expect(by("PRICEMOVE").note).toMatch(/price suggests 1-for-5 split; check/);
    expect(c.counts).toEqual({ new: 1, added: 2, trimmed: 1, exited: 1, unchanged: 3, notReported: 0 });
    expect(c.valueUnitsFlags).toEqual([]);
  });

  it("the newest quarter has the value-units flag: values in thousands, the diff is on shares only", () => {
    const c = pageChanges(db, id(), undefined, undefined)!;
    expect(c.period).toBe(quarters()[2]);
    expect(c.valueUnitsFlags).toEqual([{ label: "Sample Splits Fund LP" }]);
    expect(c.items.every((i) => i.splitRatio === null)).toBe(true); // no split detection in a flagged pair
    expect(c.counts).toMatchObject({ added: 1, trimmed: 1, unchanged: 5 });
  });

  it("the Investor page shows the notes and the flag, and the excluded issuer with its badge", async () => {
    const q2 = await html(InvestorPage, sp({ period: quarters()[1] }, { slug: "sample-splits" }));
    for (const text of ["split-adjusted 10-for-1", "split-adjusted 1-for-20", "CUSIP changed", "price suggests 1-for-5 split; check", "Excluded", "exited", "new position"]) expect(q2).toContain(text);
    const q3 = await html(InvestorPage, sp({}, { slug: "sample-splits" }));
    expect(q3).toContain('data-testid="f13-value-units"');
    expect(q3).toContain("look reported in thousands");
  });

  it("the excluded issuer is never in the would-be summary; the split-adjusted lines carry their note", async () => {
    const { buildSummary } = await import("@/lib/investors/f13-summary");
    const b = buildSummary(db, id(), quarters()[1])!;
    expect(b.body).not.toContain("VANTAGE");
    expect(b.body).toContain("Split-adjusted: SPLITTER ONE INC 10-for-1, unchanged");
    expect(b.body).toContain("(CUSIP changed)");
    expect(b.body).toMatch(/Added: NAMEPAIR HOLDINGS INC \+5K sh \(\+10%\) \(CUSIP changed\)/);
    expect(b.body.length).toBeLessThanOrEqual(1024);
  });
});

describe("Status: the 13F wave panel", () => {
  it("the wave quarter, deadline, a row per investor and the summary mode and flag count", async () => {
    const wave = f13Wave(db, new Date().toISOString().slice(0, 10));
    const out = await html(StatusPage, sp());
    expect(out).toContain('data-testid="f13-wave"');
    if (wave) {
      expect(out).toContain(`deadline ${wave.deadline}`);
      const rows = waveRows(db, wave.wavePeriod);
      expect(rows.map((r) => r.slug)).toEqual(expect.arrayContaining(["sample-activist", "sample-splits"]));
      expect(out.match(/data-testid="f13-wave-row"/g)).toHaveLength(rows.length);
    }
    expect(out).toContain('data-testid="f13-summary-mode">digest<');
    expect(out).toMatch(/data-testid="f13-open-flags">1</); // the sample-activist flag
  });

  it("waiting n of m and filer missing show as such", () => {
    const wave = f13Wave(db, new Date().toISOString().slice(0, 10));
    const period = wave?.wavePeriod ?? quarters()[2];
    db.prepare("UPDATE f13_period SET status = 'waiting' WHERE investor_id = ? AND period = ?").run(id(), period);
    expect(waveRows(db, period).find((r) => r.slug === "sample-splits")).toMatchObject({ state: "waiting" });
    db.prepare("UPDATE f13_period SET status = 'filer_missing' WHERE investor_id = ? AND period = ?").run(id(), period);
    expect(waveRows(db, period).find((r) => r.slug === "sample-splits")).toMatchObject({ state: "filer_missing" });
    db.prepare("UPDATE f13_period SET status = 'complete' WHERE investor_id = ? AND period = ?").run(id(), period);
  });

  it("parse warnings of stored 13Fs are listed on Status", async () => {
    db.prepare("UPDATE f13_filing SET parse_warning = '1 row with unknown putCall skipped' WHERE investor_id = ? AND is_latest = 1").run(id());
    const out = await html(StatusPage, sp());
    expect(out).toContain('data-testid="f13-parse-warnings"');
    expect(out).toContain("1 row with unknown putCall skipped");
  });
});

describe("Ticker page: the change line of the Big investors card", () => {
  const line = async (ticker: string) => {
    const out = await html(TickerPage, sp({}, { ticker }));
    return [...out.matchAll(/data-testid="big-investor-change">([^<]*)</g)].map((m) => m[1]);
  };
  it("added, with shares and percent, the quarter at the end", async () => {
    expect(await line("BFLD")).toEqual(["added 80K sh (+114.3%), Q3 2026"]);
  });
  it("a sample watch-list ticker is untouched by sample-splits: no investors card, no name match", async () => {
    expect(await line("IRBR")).toEqual([]);
    expect(await html(TickerPage, sp({}, { ticker: "IRBR" }))).not.toContain('data-testid="big-investors"');
    expect(db.prepare("SELECT count(*) FROM cusip_map WHERE source = 'name' AND cusip6 LIKE '9100%'").pluck().get()).toBe(0);
    // The excluded made-up issuer is resolved by a hand-made cusip_map row, with no ticker.
    expect(db.prepare("SELECT issuer_cik, ticker, source FROM cusip_map WHERE cusip6 = '910004'").get()).toEqual({ issuer_cik: "0009700088", ticker: null, source: "manual" });
  });
  it("a new position", async () => {
    expect(await line("SMPLX")).toEqual(["new position, Q3 2026"]);
  });
});
