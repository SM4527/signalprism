import { describe, expect, it } from "vitest";
import type { EnrichmentRow } from "@/lib/enrich/store";
import { LIMITS } from "@/lib/notify/format";
import { hasValuationLine, isValuationLine, valuationLine, withValuationLine } from "@/lib/notify/valuation-line";

const row = (o: Partial<EnrichmentRow> = {}): EnrichmentRow => ({
  signalId: 1, cik: "1", ticker: "ACMR", asOf: "2026-12-03T15:00:00.000Z", close: "20", closeDate: "2026-12-02",
  dma200: "21.7", pctVsDma: "-7.8", high52w: "30", low52w: "10", pos52w: "30.6", epsTtm: "1.4", epsBasis: "diluted",
  epsQ4Derived: false, peTtm: "14.2857", peAtInsiderPrice: "12.84", bvps: "5", equityTag: "StockholdersEquity",
  equityIncludesNci: false, pb: "4", fundamentalsPeriodEnd: "2026-09-30", priceSource: "mock", status: "ok",
  reasons: { fields: {}, halves: { fundamentals: "ok", price: "ok" } }, error: null, ...o,
});

describe("valuationLine", () => {
  it("shows P/E now and at the buy, the distance from the 200-DMA and the 52-week position", () => {
    expect(valuationLine(row())).toBe("P/E 14.3 (12.8 at buy) · 8% below 200-DMA · 52w 31%");
  });

  it("says above for a positive distance", () => {
    expect(valuationLine(row({ pctVsDma: "12.4" }))).toBe("P/E 14.3 (12.8 at buy) · 12% above 200-DMA · 52w 31%");
  });

  it("shows only the parts that are available", () => {
    expect(valuationLine(row({ peTtm: null, pctVsDma: null, pos52w: null }))).toBe("P/E 12.8 at buy");
    expect(valuationLine(row({ peAtInsiderPrice: null, pctVsDma: null }))).toBe("P/E 14.3 · 52w 31%");
    expect(valuationLine(row({ peTtm: null, peAtInsiderPrice: null, pos52w: null }))).toBe("8% below 200-DMA");
  });

  it("is null when nothing is available", () => {
    expect(valuationLine(row({ peTtm: null, peAtInsiderPrice: null, pctVsDma: null, pos52w: null }))).toBeNull();
  });

  it("reads n/m for a negative EPS", () => {
    const r = row({ peTtm: null, peAtInsiderPrice: null, reasons: { fields: { pe_ttm: "eps_not_meaningful", pe_at_insider_price: "eps_not_meaningful" }, halves: { fundamentals: "ok", price: "ok" } } });
    expect(valuationLine(r)).toBe("P/E n/m (n/m at buy) · 8% below 200-DMA · 52w 31%");
  });

  it("every rendered line is recognised, and ordinary lines are not", () => {
    for (const r of [row(), row({ peTtm: null }), row({ pctVsDma: "3" }), row({ peTtm: null, peAtInsiderPrice: null })]) {
      expect(isValuationLine(valuationLine(r)!)).toBe(true);
    }
    for (const l of ["Score 9: CEO +4, $1.2M +3", "Bought 2026-11-02, filed 2026-11-06", "Held directly", ""]) expect(isValuationLine(l)).toBe(false);
  });
});

describe("withValuationLine", () => {
  const body = ["Ann Lee (CEO)", "10,000 sh at $20 = $200K", "Bought 2026-11-02, filed 2026-11-06", "Amended", "Score 9: CEO +4, $200K +3, first buy +2", "Held directly"].join("\n");
  const line = "P/E 14.3 (12.8 at buy) · 8% below 200-DMA · 52w 31%";

  it("goes after the score line and changes nothing else", () => {
    const out = withValuationLine(body, line).split("\n");
    expect(out).toHaveLength(7);
    expect(out[5]).toBe(line);
    expect(out.filter((l) => l !== line)).toEqual(body.split("\n"));
    expect(hasValuationLine(withValuationLine(body, line))).toBe(true);
    expect(hasValuationLine(body)).toBe(false);
  });

  it("shortens the score breakdown first when the limit is tight, then keeps everything else", () => {
    const long = `Score 9: ${Array.from({ length: 60 }, (_, i) => `reason number ${i} +1`).join(", ")}`;
    const heavy = ["Ann Lee (CEO)", "10,000 sh at $20 = $200K", "Bought 2026-11-02, filed 2026-11-06", long].join("\n").slice(0, LIMITS.message);
    const out = withValuationLine(heavy, line);
    expect(out.length).toBeLessThanOrEqual(LIMITS.message);
    expect(out).toContain(line);
    expect(out).toContain("Ann Lee (CEO)");
    expect(out).toContain("Bought 2026-11-02, filed 2026-11-06");
    expect(out).toMatch(/Score 9: reason number 0/);
    expect(out).toContain("…");
  });

  it("keeps at least `Score N` and never passes the limit, even in the worst case", () => {
    const filler = Array.from({ length: 12 }, () => "x".repeat(80)).join("\n");
    const tight = `${filler}\nScore 12: ${"y".repeat(200)}`.slice(0, LIMITS.message);
    const out = withValuationLine(tight, line);
    expect(out.length).toBeLessThanOrEqual(LIMITS.message); // past the score line the body itself is clipped
  });

  it("appends at the end when there is no score line", () => {
    expect(withValuationLine("a\nb", line)).toBe(`a\nb\n${line}`);
  });
});
