import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ReturnCell } from "@/components/return-cell";
import { ReturnsLine } from "@/components/returns-line";
import { ScoreCheckCard } from "@/components/score-check-card";
import { openDb } from "@/lib/db";
import { MockPriceProvider } from "@/lib/enrich/mock-price-provider";
import { allLiveSignals, signalsForIssuer } from "@/lib/queries/signals";
import { seedSampleReturns } from "@/lib/returns/seed";
import { scoreCheck } from "@/lib/returns/score-check";
import { DEFAULT_FIXTURES, sampleBuyAnchors, seedSample } from "@/lib/seed-sample";
import { seedDefaults } from "@/lib/signals/rules";

// The pages themselves need Turbopack and Google Fonts, so the markup of each piece is checked here on the sample.
const TODAY = "2026-12-06";
const db = openDb(":memory:");
seedDefaults(db);
seedSample(db, TODAY, DEFAULT_FIXTURES);
await seedSampleReturns(db, new MockPriceProvider({ today: TODAY, anchors: sampleBuyAnchors(TODAY) }), new Date(`${TODAY}T15:00:00Z`), [30, 90], "SPY");
const acmr = signalsForIssuer(db, "0009000001");
const line = (s: (typeof acmr)[number]) => renderToStaticMarkup(createElement(ReturnsLine, { returns: s.returns, signal: s }));

describe("ReturnsLine", () => {
  it("shows both horizons with return, benchmark return and excess, and the dates it rests on", () => {
    const aged = acmr.find((s) => s.returns?.horizons.every((h) => h.status === "ok"))!;
    const out = line(aged);
    expect(out).toMatch(/30d [+-]?\d+\.\d% vs SPY [+-]?\d+\.\d% \([+-]?\d+\.\d pp\)/);
    expect(out).toMatch(/90d [+-]?\d+\.\d% vs SPY [+-]?\d+\.\d% \([+-]?\d+\.\d pp\)/);
    expect(out).toContain("Price return after filing");
    expect(out).toContain("first close after the filing");
    expect(out).toContain("dividends excluded");
    expect(out).toMatch(/price dates 30d \d{4}-\d{2}-\d{2}, 90d \d{4}-\d{2}-\d{2}/);
  });
  it("a recent signal waits, with the date", () => {
    expect(line(acmr.find((s) => s.returns?.horizons.every((h) => h.status === "pending"))!)).toMatch(/30d waiting for \d{4}-\d{2}-\d{2}/);
  });
  it("no row says why", () => {
    expect(renderToStaticMarkup(createElement(ReturnsLine, { returns: null, signal: { planKind: "espp", roundTrip: false } }))).toContain("plan purchase: no returns");
  });
});

describe("ReturnCell", () => {
  const cell = (days: number, s: Parameters<typeof ReturnCell>[0]["s"]) => renderToStaticMarkup(createElement("table", null, createElement("tbody", null, createElement("tr", null, createElement(ReturnCell, { s, days, testId: `col-ret${days}` })))));
  it("ok shows a signed number and a colour class; pending shows …; unavailable shows — with the reason", () => {
    const rows = allLiveSignals(db);
    const outs = rows.map((s) => cell(30, s));
    expect(outs.some((o) => /data-testid="col-ret30"[^>]*>[+-]\d+\.\d</.test(o) && /text-(emerald|red)-400/.test(o))).toBe(true);
    expect(outs.some((o) => o.includes(">…<") && /title="waiting for \d{4}-\d{2}-\d{2}"/.test(o))).toBe(true);
    expect(outs.some((o) => o.includes(">—<") && o.includes('title="the price provider has no data for this ticker"'))).toBe(true);
    expect(outs.some((o) => o.includes(">—<") && o.includes("no price ticker for this issuer"))).toBe(true);
    expect(outs.every((o) => !o.includes("-0.0"))).toBe(true);
  });
});

describe("ScoreCheckCard", () => {
  const out = renderToStaticMarkup(createElement(ScoreCheckCard, { groups: scoreCheck(allLiveSignals(db)), benchmark: "SPY" }));
  it("has the eight groups, 'too few' for small ones, and the caveat line", () => {
    expect((out.match(/data-testid="score-check-row"/g) ?? []).length).toBe(8);
    expect(out).toContain('data-testid="too-few"');
    expect(out).toContain(">too few<");
    expect(out).toContain("Price return vs SPY from the first close after filing. Small samples; not a prediction.");
  });
  it("shows numbers (and no -0.0) for a group with at least 10 ok signals", () => {
    // The sample has 9 ok signals at 30 days in all, so its card is all "too few"; numbers are checked on made-up rows.
    const rows = Array.from({ length: 12 }, (_, i) => ({
      score: 6, inCluster: false, role: "CEO" as const,
      returns: { benchmark: "SPY", baseDate: "b", horizons: [{ days: 30, status: "ok" as const, reason: null, targetDate: "t", priceDate: "p", retPct: "1", benchRetPct: "1", excessPp: i < 6 ? "-0.04" : "2.5" }] },
    }));
    const html = renderToStaticMarkup(createElement(ScoreCheckCard, { groups: scoreCheck(rows), benchmark: "SPY" }));
    expect(html).toMatch(/\+1\.2 pp/); // median of six -0.04 and six 2.5 is 1.23
    expect(html).toContain("50% (6/12)");
    expect(html).not.toContain("-0.0");
  });
});
