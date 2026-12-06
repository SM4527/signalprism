import { describe, expect, it } from "vitest";
import { listSignals, DEFAULT_FILTERS, signalsForIssuer } from "@/lib/queries/signals";
import { fillReturns } from "@/lib/returns/fill";
import { benchmarkName, loadReturns } from "@/lib/returns/view";
import { openDb } from "@/lib/db";
import { MockPriceProvider } from "@/lib/enrich/mock-price-provider";
import { DEFAULT_FIXTURES, sampleBuyAnchors, seedSample } from "@/lib/seed-sample";
import { seedDefaults } from "@/lib/signals/rules";
import { addSignal, makeDb } from "./helpers";

describe("loadReturns", () => {
  it("groups rows per signal, horizons ascending, strings kept; signals without rows are absent", () => {
    const db = makeDb();
    addSignal(db, { id: 1, filedAt: "2026-08-14" });
    addSignal(db, { id: 2, filedAt: "2026-08-14", cik: "0009002000" });
    const put = db.prepare("INSERT INTO signal_return (signal_id, horizon_days, status, bench_ticker, base_date, target_date, price_date, ret_pct, bench_ret_pct, excess_pp) VALUES (?, ?, ?, 'SPY', '2026-08-17', ?, ?, ?, ?, ?)");
    put.run(1, 90, "pending", "2026-11-15", null, null, null, null);
    put.run(1, 30, "ok", "2026-09-16", "2026-09-16", "6.1250", "1.9030", "4.2220");
    const m = loadReturns(db, [1, 2]);
    expect([...m.keys()]).toEqual([1]);
    expect(m.get(1)).toEqual({
      benchmark: "SPY", baseDate: "2026-08-17",
      horizons: [
        { days: 30, status: "ok", reason: null, targetDate: "2026-09-16", priceDate: "2026-09-16", retPct: "6.1250", benchRetPct: "1.9030", excessPp: "4.2220" },
        { days: 90, status: "pending", reason: null, targetDate: "2026-11-15", priceDate: null, retPct: null, benchRetPct: null, excessPp: null },
      ],
    });
  });
  it("handles more ids than one query takes", () => {
    const db = makeDb();
    expect(loadReturns(db, Array.from({ length: 1200 }, (_, i) => i + 1)).size).toBe(0);
  });
});

describe("benchmarkName", () => {
  it("is the row's own benchmark, else the configured one", () => {
    expect(benchmarkName([{ returns: null }, { returns: { benchmark: "SPY", baseDate: null, horizons: [] } }], "QQQ")).toBe("SPY");
    expect(benchmarkName([], "QQQ")).toBe("QQQ");
    expect(benchmarkName([{ returns: null }], "QQQ")).toBe("QQQ");
    expect(benchmarkName([{ returns: { benchmark: null, baseDate: null, horizons: [] } }], "QQQ")).toBe("QQQ");
  });
});

describe("signal rows carry returns (the sample)", () => {
  const TODAY = "2026-12-06";
  const db = openDb(":memory:");
  seedDefaults(db);
  seedSample(db, TODAY, DEFAULT_FIXTURES);
  const filled = fillReturns(db, new MockPriceProvider({ today: TODAY, anchors: sampleBuyAnchors(TODAY) }), {
    now: new Date(`${TODAY}T15:00:00Z`), horizons: [30, 90], benchmark: "SPY", budgetMs: 60_000, maxNewTickers: null,
  });

  it("listSignals and signalsForIssuer attach them; plan purchases and round trips get null", async () => {
    await filled;
    const rows = listSignals(db, { ...DEFAULT_FILTERS, days: 400, hidePlan: false, hideRoundTrips: false, watchedOnly: false }, TODAY);
    expect(rows.some((r) => r.returns !== null)).toBe(true);
    for (const r of rows.filter((r) => r.planKind || r.roundTrip)) expect(r.returns, `${r.ticker} ${r.id}`).toBeNull();
    const acmr = signalsForIssuer(db, "0009000001");
    expect(acmr.filter((s) => s.returns?.horizons.every((h) => h.status === "ok")).length).toBeGreaterThanOrEqual(1);
    expect(acmr.some((s) => s.returns?.horizons.some((h) => h.status === "pending"))).toBe(true);
  });
});
