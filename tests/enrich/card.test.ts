import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ValuationCard } from "@/components/valuation-card";
import type { EnrichmentRow } from "@/lib/enrich/store";

const base = {
  signalId: 1, cik: "1", ticker: "XYZ", asOf: "2026-12-03T15:00:00Z", close: null, closeDate: null, dma200: null, pctVsDma: null,
  high52w: null, low52w: null, pos52w: null, epsTtm: null, epsBasis: null, epsQ4Derived: false, peTtm: null, peAtInsiderPrice: null,
  bvps: null, equityTag: null, equityIncludesNci: null, pb: null, fundamentalsPeriodEnd: null, priceSource: "mock", status: "partial",
  reasons: { fields: {}, halves: { fundamentals: "ok", price: "ok" } }, error: null,
} as unknown as EnrichmentRow;

const html = (e: Partial<EnrichmentRow>, sample = true) =>
  renderToStaticMarkup(createElement(ValuationCard, { e: { ...base, ...e } as EnrichmentRow, sample, windowDays: 7 }));

describe("Valuation card", () => {
  it("shows n/m with the EPS figure behind it, and the basis, approx and Q4-derived notes", () => {
    const h = html({
      close: "20", closeDate: "2026-12-02", epsTtm: "-0.5", epsBasis: "diluted", epsQ4Derived: true,
      reasons: { fields: { pe_ttm: "eps_not_meaningful", pe_at_insider_price: "eps_not_meaningful" }, halves: { fundamentals: "ok", price: "ok" } },
    } as never);
    expect(h).toContain("n/m");
    expect(h).toContain("EPS is zero or negative (EPS -0.5)");
    expect(h).toContain("diluted EPS, approx");
    expect(h).toContain("Q4 derived");
  });

  it("notes equity that includes non-controlling interests, with the period end", () => {
    const h = html({ bvps: "46.9", equityTag: "StockholdersEquityInclNci", equityIncludesNci: true, fundamentalsPeriodEnd: "2026-09-30" });
    expect(h).toContain("includes non-controlling interests");
    expect(h).toContain("2026-09-30");
  });

  it("sample wording for missing halves, never bare dashes alone", () => {
    const h = html({ reasons: { fields: {}, halves: { fundamentals: "no_facts", price: "price_unavailable" } } } as never);
    expect(h).toContain("No sample price data");
    expect(h).toContain("No sample fundamentals data");
    expect(html({ reasons: { fields: {}, halves: { fundamentals: "no_facts", price: "no_ticker" } } } as never)).toContain("No ticker");
  });
});
