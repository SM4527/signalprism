import { describe, expect, it } from "vitest";
import { fmtPct0, fmtPrice, fmtRatio, fmtSignedPct, halfNotices } from "@/lib/enrich/display";
import type { EnrichmentRow } from "@/lib/enrich/store";

const row = (halves: { fundamentals: string; price: string }): EnrichmentRow =>
  ({ reasons: { fields: {}, halves } }) as EnrichmentRow;

describe("formatting", () => {
  it("ratios: one decimal, n/m for a not-meaningful reason, a dash when missing", () => {
    expect(fmtRatio("14.2857", null)).toBe("14.3");
    expect(fmtRatio("0.05", null)).toBe("0.1");
    expect(fmtRatio(null, "eps_not_meaningful")).toBe("n/m");
    expect(fmtRatio(null, "equity_not_meaningful")).toBe("n/m");
    expect(fmtRatio(null, "backfill_no_price")).toBe("—");
    expect(fmtRatio(null, undefined)).toBe("—");
  });

  it("signed percentages and prices", () => {
    expect(fmtSignedPct("-7.84")).toBe("-7.8%");
    expect(fmtSignedPct("12.35")).toBe("+12.4%");
    expect(fmtSignedPct("0")).toBe("+0.0%");
    expect(fmtSignedPct(null)).toBe("—");
    expect(fmtPrice("20.5")).toBe("$20.50");
    expect(fmtPrice(null)).toBe("—");
    expect(fmtPct0("30.6")).toBe("31%");
  });
});

describe("what to say when a half is missing", () => {
  it("sample wording for the mock provider and the sample fundamentals", () => {
    const n = halfNotices(row({ fundamentals: "no_facts", price: "price_unavailable" }), { sample: true, windowDays: 400 });
    expect(n).toEqual({ price: "No sample price data", fundamentals: "No sample fundamentals data" });
  });

  it("live wording differs, and a ticker-less signal says No ticker", () => {
    expect(halfNotices(row({ fundamentals: "no_facts", price: "price_unavailable" }), { sample: false, windowDays: 7 })).toEqual({
      price: "Price data unavailable.",
      fundamentals: "No fundamentals found for this company.",
    });
    expect(halfNotices(row({ fundamentals: "no_facts", price: "no_ticker" }), { sample: true, windowDays: 7 }).price).toBe("No ticker");
  });

  it("backfill names the window; ok halves say nothing", () => {
    expect(halfNotices(row({ fundamentals: "ok", price: "backfill_no_price" }), { sample: false, windowDays: 7 })).toEqual({
      price: "No price lookup: filed more than 7 days before this snapshot.",
      fundamentals: null,
    });
    expect(halfNotices(row({ fundamentals: "ok", price: "ok" }), { sample: true, windowDays: 7 })).toEqual({ price: null, fundamentals: null });
  });
});
