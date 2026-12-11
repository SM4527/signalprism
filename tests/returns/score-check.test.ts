import { describe, expect, it } from "vitest";
import { openDb } from "@/lib/db";
import { MockPriceProvider } from "@/lib/enrich/mock-price-provider";
import { allLiveSignals, type SignalListRow } from "@/lib/queries/signals";
import { seedSampleReturns } from "@/lib/returns/seed";
import { fmtBeat, median, MIN_N, scoreCheck, type CheckRow } from "@/lib/returns/score-check";
import type { HorizonView, ReturnsView } from "@/lib/returns/view";
import { recomputeIssuer } from "@/lib/signals/recompute";
import { DEFAULT_FIXTURES, sampleBuyAnchors, seedSample } from "@/lib/seed-sample";
import { seedDefaults } from "@/lib/signals/rules";
import { addDays } from "@/lib/signals/dates";

const ok = (excess: string | null, days = 30): HorizonView => ({ days, status: "ok", reason: null, targetDate: "t", priceDate: "p", retPct: "1", benchRetPct: "1", excessPp: excess });
const rv = (...hs: HorizonView[]): ReturnsView => ({ benchmark: "SPY", baseDate: "b", horizons: hs });
const row = (o: Partial<CheckRow> & { excess30?: string }): CheckRow => ({
  score: 5, inCluster: false, superinvestor: false, role: "OTHER_OFFICER", returns: o.excess30 === undefined ? null : rv(ok(o.excess30)), ...o,
});
const many = (n: number, o: Partial<CheckRow> = {}, excess: (i: number) => string = (i) => String(i + 1)) =>
  Array.from({ length: n }, (_, i) => row({ ...o, excess30: excess(i) }));
const by = (rows: CheckRow[], label: string) => scoreCheck(rows).find((g) => g.label === label)!;

describe("median", () => {
  it("odd n takes the middle; even n the mean of the two middle ones", () => {
    expect(median(["3", "1", "2"])).toBe("2.0000");
    expect(median(["4", "1", "3", "2"])).toBe("2.5000");
    expect(median(["-1.5", "-0.5"])).toBe("-1.0000");
  });
  it("is not moved by one outlier", () => {
    expect(median(["1", "2", "3", "4", "300"])).toBe("3.0000");
  });
});

describe("n < 10 shows too few", () => {
  it("9 signals: no numbers; 10: numbers", () => {
    expect(by(many(MIN_N - 1), "All").cells[30]).toEqual({ n: 9, tooFew: true, median: null, beat: null });
    expect(by(many(MIN_N), "All").cells[30]).toMatchObject({ n: 10, tooFew: false, median: "5.5000", beat: 10 });
  });
  it("is decided per horizon", () => {
    const rows = many(10).map((r) => ({ ...r, returns: rv(ok("1", 30), ok(null, 90)) }));
    const all = by(rows, "All").cells;
    expect(all[30].tooFew).toBe(false);
    expect(all[90]).toMatchObject({ n: 0, tooFew: true });
  });
});

describe("beat share", () => {
  it("counts only excess > 0: a tie is not a beat", () => {
    const rows = [...many(4, {}, () => "2"), ...many(3, {}, () => "0"), ...many(3, {}, () => "-1")];
    expect(by(rows, "All").cells[30]).toMatchObject({ n: 10, beat: 4 });
    expect(fmtBeat(4, 10)).toBe("40% (4/10)");
    expect(fmtBeat(8, 13)).toBe("62% (8/13)");
  });
});

describe("rows that count", () => {
  it("only ok rows: pending, unavailable and signals with no returns are excluded", () => {
    const pending: HorizonView = { ...ok(null), status: "pending" };
    const gone: HorizonView = { ...ok(null), status: "unavailable", reason: "missing_bar" };
    const rows = [...many(10), row({ returns: rv(pending) }), row({ returns: rv(gone) }), row({})];
    expect(by(rows, "All").cells[30].n).toBe(10);
  });
  it("a negative median never reads -0.0 in the stored string and keeps its sign", () => {
    expect(by(many(10, {}, () => "-0.00004"), "All").cells[30].median).toBe("0.0000");
  });
});

describe("groups", () => {
  it("score bands split at 5/6 and 9/10", () => {
    const rows = [5, 6, 9, 10].flatMap((score) => many(10, { score }));
    expect(by(rows, "Score ≤ 5").cells[30].n).toBe(10);
    expect(by(rows, "Score 6–9").cells[30].n).toBe(20);
    expect(by(rows, "Score ≥ 10").cells[30].n).toBe(10);
    expect(by(rows, "All").cells[30].n).toBe(40);
  });
  it("cluster and role groups partition the rows", () => {
    const rows = [...many(10, { inCluster: true, role: "CEO" }), ...many(10, { inCluster: false, role: "CFO" }), ...many(10, { role: "DIRECTOR" })];
    expect(by(rows, "In a cluster").cells[30].n).toBe(10);
    expect(by(rows, "Not in a cluster").cells[30].n).toBe(20);
    expect(by(rows, "CEO or CFO").cells[30].n).toBe(20);
    expect(by(rows, "Other roles").cells[30].n).toBe(10);
  });
});

describe("the superinvestor group (M10, 10c)", () => {
  it("splits the rows into held and not held; both are 'too few' under 10 and show numbers from 10", () => {
    const rows = [...many(9, { superinvestor: true }), ...many(10, { superinvestor: false })];
    expect(by(rows, "Superinvestor-held").cells[30]).toEqual({ n: 9, tooFew: true, median: null, beat: null });
    expect(by(rows, "Not superinvestor-held").cells[30]).toMatchObject({ n: 10, tooFew: false, median: "5.5000", beat: 10 });
    const more = [...rows, ...many(1, { superinvestor: true })];
    expect(by(more, "Superinvestor-held").cells[30]).toMatchObject({ n: 10, tooFew: false });
    expect(by(more, "All").cells[30].n).toBe(20);
  });

  it("the sample's Score check lists both groups; investor-source signals are not in it", () => {
    const db = openDb(":memory:");
    seedDefaults(db);
    seedSample(db, "2026-12-10");
    const groups = scoreCheck(allLiveSignals(db)).map((g) => g.label);
    expect(groups).toEqual(expect.arrayContaining(["Superinvestor-held", "Not superinvestor-held"]));
    expect(allLiveSignals(db).every((s) => !s.superinvestor)).toBe(true); // no 13F in this one
  });
});

describe("stable over time and one count per joint filing (the sample)", () => {
  const TODAY = "2026-12-06";
  const db = openDb(":memory:");
  seedDefaults(db);
  seedSample(db, TODAY, DEFAULT_FIXTURES);
  const prices = new MockPriceProvider({ today: TODAY, anchors: sampleBuyAnchors(TODAY) });
  const groupOf = (r: SignalListRow) => [r.score >= 10 ? "hi" : r.score >= 6 ? "mid" : "lo", r.inCluster, r.role === "CEO" || r.role === "CFO"].join("|");
  const membership = () => new Map(allLiveSignals(db).map((r) => [r.id, groupOf(r)]));

  it("moving 'today' forward by 90 days changes no signal's group, nor the card", async () => {
    await seedSampleReturns(db, prices, new Date(`${TODAY}T15:00:00Z`), [30, 90], "SPY");
    const before = membership();
    const card = scoreCheck(allLiveSignals(db));
    expect(before.size).toBeGreaterThan(10);
    // The same recompute the app runs later, with the anchor date 90 days on.
    const later = addDays(TODAY, 90);
    for (const cik of db.prepare("SELECT DISTINCT issuer_cik FROM signal").pluck().all() as string[]) recomputeIssuer(db, cik, later);
    expect(membership()).toEqual(before);
    expect(scoreCheck(allLiveSignals(db))).toEqual(card);
  });

  it("a joint-filer pair is one row, so it counts once", () => {
    const joint = db.prepare("SELECT filing_id, joint_group_id FROM reporting_owner WHERE joint_group_id IS NOT NULL GROUP BY filing_id, joint_group_id HAVING count(*) > 1").all() as { filing_id: number; joint_group_id: string }[];
    expect(joint.length).toBeGreaterThan(0);
    const rows = allLiveSignals(db);
    for (const j of joint) expect(rows.filter((r) => r.filingId === j.filing_id && r.jointGroupId === j.joint_group_id)).toHaveLength(1);
  });
});
