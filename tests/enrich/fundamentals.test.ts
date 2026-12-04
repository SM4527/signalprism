import { describe, expect, it } from "vitest";
import { computeBvps, computeTtmEps, computeValuation, parseTrimmedFacts } from "@/lib/enrich/fundamentals";
import { D, daysBetween } from "@/lib/enrich/metric";
import { BASIC, CSSO, DEI, DILUTED, MI, SE, SEI, fact, factVal, facts, loadFacts } from "./facts";

const AS_OF = "2026-12-03";
const sum = (...v: string[]) => v.reduce((s, x) => s.plus(x), new D(0)).toFixed();

describe("TTM EPS", () => {
  it("derives Q4 as FY − 9-month YTD and flags it (synthetic_missing_q4)", () => {
    const f = loadFacts("synthetic_missing_q4");
    const e = computeTtmEps(f, "2026-05-31");
    // Q4 2025 = 1.00 − 0.60 = 0.40; TTM = Q2 0.20 + Q3 0.30 + Q4 0.40 + Q1'26 0.50
    expect(e.value).toBe("1.4");
    expect(e.derivedQ4).toBe(true);
    expect(e.tag).toBe("diluted");
    expect(e.periodEnd).toBe("2026-03-31");
    expect(e.quarters.map((q) => [q.end, q.derived])).toEqual([
      ["2025-06-30", false], ["2025-09-30", false], ["2025-12-31", true], ["2026-03-31", false],
    ]);
  });

  it("derives Q4 from FY − Q1 − Q2 − Q3 when no 9-month figure exists", () => {
    const f = facts({
      [DILUTED]: [
        fact("2025-01-01", "2025-03-31", "0.10"), fact("2025-04-01", "2025-06-30", "0.20"),
        fact("2025-07-01", "2025-09-30", "0.30"), fact("2025-01-01", "2025-12-31", "1.00", "10-K"),
        fact("2026-01-01", "2026-03-31", "0.50"),
      ],
    });
    const e = computeTtmEps(f, "2026-05-31");
    expect(e.value).toBe("1.4");
    expect(e.derivedQ4).toBe(true);
  });

  it("returns insufficient_quarters when an FY fact has nothing to derive Q4 from", () => {
    const f = facts({
      [DILUTED]: [fact("2025-01-01", "2025-12-31", "1.00", "10-K"), fact("2026-01-01", "2026-03-31", "0.50")],
    });
    const e = computeTtmEps(f, "2026-05-31");
    expect(e).toMatchObject({ value: null, reason: "insufficient_quarters", derivedQ4: false });
  });

  it("AT&T (calendar year): Q4 2025 derived from the 10-K and the 9-month YTD", () => {
    // 10-K 0000732717-26-000120 (FY 2025), 10-Q 0000732717-26-000372 (9M 2025), -000206 (Q1), -000297 (Q2), -000372 (Q3)
    const f = loadFacts("ATT_CIK0000732717");
    const t = "us-gaap:EarningsPerShareDiluted";
    const q4 = new D(factVal(f, t, "2025-01-01", "2025-12-31")).minus(factVal(f, t, "2025-01-01", "2025-09-30")).toFixed();
    const e = computeTtmEps(f, AS_OF);
    expect(e.derivedQ4).toBe(true);
    expect(e.value).toBe(
      sum(q4, factVal(f, t, "2026-01-01", "2026-03-31"), factVal(f, t, "2026-04-01", "2026-06-30"), factVal(f, t, "2026-07-01", "2026-09-30")),
    );
    expect(e.periodEnd).toBe("2026-09-30");
  });

  it("Microsoft (June fiscal year): Q4 FY26 = FY26 − 9M YTD, Q1 FY27 is the latest quarter", () => {
    // 10-K 0001193125-26-323660 (FY26), 10-Q 0001193125-26-191507 (9M YTD, Q3), -027207 (Q2), -436133 (Q1 FY27)
    const f = loadFacts("MSFT_CIK0000789019");
    const t = "us-gaap:EarningsPerShareDiluted";
    const q4 = new D(factVal(f, t, "2025-07-01", "2026-06-30")).minus(factVal(f, t, "2025-07-01", "2026-03-31")).toFixed();
    const e = computeTtmEps(f, AS_OF);
    expect(e.quarters.map((q) => q.end)).toEqual(["2025-12-31", "2026-03-31", "2026-06-30", "2026-09-30"]);
    expect(e.quarters[2]).toMatchObject({ derived: true, val: q4 });
    expect(e.value).toBe(
      sum(factVal(f, t, "2025-10-01", "2025-12-31"), factVal(f, t, "2026-01-01", "2026-03-31"), q4, factVal(f, t, "2026-07-01", "2026-09-30")),
    );
  });

  it("non-calendar fiscal year (synthetic_fiscal_year_june)", () => {
    const e = computeTtmEps(loadFacts("synthetic_fiscal_year_june"), "2026-11-15");
    // Q4 FY26 = 3.00 − 2.10 = 0.90; TTM = 0.70 + 0.80 + 0.90 + 1.00
    expect(e.value).toBe("3.4");
    expect(e.periodEnd).toBe("2026-09-30");
    expect(e.derivedQ4).toBe(true);
  });

  it("uses a directly reported 10-K Q4 instead of deriving (Simon)", () => {
    // 10-K 0001104659-26-019419 reports 2025-10-01..2025-12-31 on its own; 10-Qs -058640, -093360, -123591
    const f = loadFacts("SPG_CIK0001063761");
    const t = "us-gaap:EarningsPerShareDiluted";
    const e = computeTtmEps(f, AS_OF);
    expect(e.derivedQ4).toBe(false);
    expect(e.value).toBe(
      sum(factVal(f, t, "2025-10-01", "2025-12-31"), factVal(f, t, "2026-01-01", "2026-03-31"), factVal(f, t, "2026-04-01", "2026-06-30"), factVal(f, t, "2026-07-01", "2026-09-30")),
    );
  });

  it("falls back to basic EPS when only basic exists (synthetic_basic_only)", () => {
    const e = computeTtmEps(loadFacts("synthetic_basic_only"), "2026-05-31");
    expect(e).toMatchObject({ value: "1.9", tag: "basic", reason: null });
  });

  it("falls back to basic when diluted cannot make four quarters, and never mixes the two", () => {
    const quarters = [["2025-04-01", "2025-06-30"], ["2025-07-01", "2025-09-30"], ["2025-10-01", "2025-12-31"], ["2026-01-01", "2026-03-31"]];
    const f = facts({
      [DILUTED]: quarters.slice(1).map(([s, e]) => fact(s, e, "0.20")),
      [BASIC]: quarters.map(([s, e]) => fact(s, e, "0.30")),
    });
    expect(computeTtmEps(f, "2026-05-31")).toMatchObject({ value: "1.2", tag: "basic" });
  });

  it("prefers diluted when both can make four quarters (J&J)", () => {
    expect(computeTtmEps(loadFacts("JNJ_CIK0000200406"), AS_OF).tag).toBe("diluted");
  });

  it("is insufficient_quarters with three quarters (synthetic_three_quarters)", () => {
    const e = computeTtmEps(loadFacts("synthetic_three_quarters"), "2026-05-31");
    expect(e).toMatchObject({ value: null, reason: "insufficient_quarters", tag: null });
    expect(e.periodEnd).toBe("2026-03-31");
  });

  it("is no_eps_facts when neither EPS tag exists", () => {
    expect(computeTtmEps(facts({}), AS_OF)).toMatchObject({ value: null, reason: "no_eps_facts", periodEnd: null });
  });

  it("is insufficient_quarters when quarters do not chain (a missing quarter in the middle)", () => {
    const f = facts({
      [DILUTED]: [
        fact("2025-04-01", "2025-06-30", "0.1"), fact("2025-10-01", "2025-12-31", "0.1"),
        fact("2026-01-01", "2026-03-31", "0.1"), fact("2026-04-01", "2026-06-30", "0.1"),
      ],
    });
    expect(computeTtmEps(f, "2026-08-01").reason).toBe("insufficient_quarters");
  });

  it("is fundamentals_stale when the latest quarter ended more than 200 days before asOf", () => {
    const f = loadFacts("synthetic_missing_q4"); // latest quarter ends 2026-03-31
    expect(computeTtmEps(f, "2026-10-17")).toMatchObject({ value: "1.4", reason: null }); // 200 days
    const stale = computeTtmEps(f, "2026-10-18"); // 201 days
    expect(stale).toMatchObject({ value: null, reason: "fundamentals_stale", periodEnd: "2026-03-31" });
  });

  it("keeps a negative sum as the value; the valuation turns it into n/m", () => {
    const e = computeTtmEps(loadFacts("synthetic_negative_eps"), "2026-05-31");
    expect(e.value).toBe("-0.2");
    const v = computeValuation({ close: "10", avgPrice: "9", eps: e, bvps: computeBvps(loadFacts("synthetic_negative_eps")) });
    expect(v.peTtm).toEqual({ value: null, reason: "eps_not_meaningful" });
    expect(v.peAtInsiderPrice).toEqual({ value: null, reason: "eps_not_meaningful" });
  });
});

describe("52/53-week calendars", () => {
  it("J&J: 364-day years and 91-day quarters classify, with Q4 derived across two fiscal years", () => {
    // 10-K 0000200406-26-000016 (FY2025, 2024-12-30..2025-12-28); 10-Q 0000200406-26-000197 (9M 2025, Q3 2026);
    // -000087 Q1 2026, -000153 Q2 2026
    const f = loadFacts("JNJ_CIK0000200406");
    const t = "us-gaap:EarningsPerShareDiluted";
    const fy = f.tags[t].find((x) => x.start === "2024-12-30" && x.end === "2025-12-28")!;
    expect(daysBetween(fy.start!, fy.end) + 1).toBe(364);
    const e = computeTtmEps(f, AS_OF);
    const q4 = new D(fy.val).minus(factVal(f, t, "2024-12-30", "2025-09-28")).toFixed();
    expect(e.quarters.map((q) => q.end)).toEqual(["2025-12-28", "2026-03-29", "2026-06-28", "2026-09-27"]);
    expect(e.quarters[0]).toMatchObject({ start: "2025-09-29", derived: true, val: q4 });
    expect(e.value).toBe(sum(q4, factVal(f, t, "2025-12-29", "2026-03-29"), factVal(f, t, "2026-03-30", "2026-06-28"), factVal(f, t, "2026-06-29", "2026-09-27")));
  });

  it("J&J: facts up to 2024-12-29 give a window whose four quarters add up to that year's FY figure", () => {
    const all = loadFacts("JNJ_CIK0000200406");
    const t = "us-gaap:EarningsPerShareDiluted";
    // As the data stood then: nothing ending after the 2024 year end.
    const f = { ...all, tags: { [t]: all.tags[t].filter((x) => x.end <= "2024-12-29") } };
    const e = computeTtmEps(f, "2025-03-01");
    expect(e.periodEnd).toBe("2024-12-29");
    expect(e.value).toBe(factVal(f, t, "2024-01-01", "2024-12-29")); // FY2024 10-K figure
  });

  it("J&J's real quarters leave no gap at all, so the 7-day tolerance is proven on a 52/53-week synthetic", () => {
    const e = computeTtmEps(loadFacts("JNJ_CIK0000200406"), AS_OF);
    const gaps = e.quarters.slice(1).map((q, i) => daysBetween(e.quarters[i].end, q.start) - 1);
    expect(gaps).toEqual([0, 0, 0]);
  });

  it("allows 1 to 7 day gaps between quarters (synthetic_fiscal_52_53: gaps of 1, 2 and 2 days)", () => {
    const e = computeTtmEps(loadFacts("synthetic_fiscal_52_53"), "2026-08-15");
    expect(e).toMatchObject({ value: "2.6", reason: null, periodEnd: "2026-06-27" });
  });

  it("accepts a 7-day gap and rejects an 8-day gap", () => {
    const build = (gap: number) => {
      const day = (n: number) => new Date(Date.UTC(2025, 0, 1) + n * 86_400_000).toISOString().slice(0, 10);
      const qs = [0, 1, 2, 3].map((i) => fact(day(i * (91 + gap)), day(i * (91 + gap) + 90), "0.25"));
      return facts({ [DILUTED]: qs });
    };
    const asOf = "2026-01-15";
    expect(computeTtmEps(build(7), asOf)).toMatchObject({ value: "1", reason: null });
    expect(computeTtmEps(build(8), asOf).reason).toBe("insufficient_quarters");
  });
});

describe("book value per share", () => {
  it("equity ÷ shares outstanding (Microsoft)", () => {
    // 10-Q 0001193125-26-436133: StockholdersEquity at 2026-09-30, dei shares at 2026-10-22
    const f = loadFacts("MSFT_CIK0000789019");
    const b = computeBvps(f);
    const expected = new D(factVal(f, SE, undefined, "2026-09-30")).div(factVal(f, DEI, undefined, "2026-10-22")).toDecimalPlaces(4).toFixed();
    expect(b).toMatchObject({ value: expected, equityTag: "StockholdersEquity", equityIncludesNci: false, sharesSource: "dei" });
  });

  it("without StockholdersEquity: NCI-inclusive equity less MinorityInterest at the same date (AT&T, P&G)", () => {
    // AT&T 10-Q 0000732717-26-000372, P&G 10-Q 0000080424-26-000256
    for (const name of ["ATT_CIK0000732717", "PG_CIK0000080424"]) {
      const f = loadFacts(name);
      const b = computeBvps(f);
      const equity = new D(factVal(f, SEI, undefined, "2026-09-30")).minus(factVal(f, MI, undefined, "2026-09-30"));
      expect(b.equityTag).toBe("StockholdersEquityLessMinorityInterest");
      expect(b.equityIncludesNci).toBe(false);
      expect(b.value).toBe(equity.div(factVal(f, DEI, undefined, b.sharesEnd!)).toDecimalPlaces(4).toFixed());
    }
  });

  it("uses the NCI-inclusive figure as-is, and says so, when no minority interest is reported", () => {
    const f = facts({ [SEI]: [fact(undefined, "2026-03-31", "900")], [DEI]: [fact(undefined, "2026-04-20", "100")] });
    expect(computeBvps(f)).toMatchObject({ value: "9", equityTag: "StockholdersEquityInclNci", equityIncludesNci: true });
  });

  it("takes the newest equity date across the tags, not the first tag that exists", () => {
    const f = facts({
      [SE]: [fact(undefined, "2025-12-31", "800")],
      [SEI]: [fact(undefined, "2026-03-31", "900")],
      [MI]: [fact(undefined, "2026-03-31", "100")],
      [DEI]: [fact(undefined, "2026-04-20", "100")],
    });
    expect(computeBvps(f)).toMatchObject({ value: "8", equityTag: "StockholdersEquityLessMinorityInterest", equityEnd: "2026-03-31" });
  });

  it("negative equity is n/m (synthetic_negative_equity)", () => {
    const f = loadFacts("synthetic_negative_equity");
    const b = computeBvps(f);
    expect(b).toMatchObject({ value: null, reason: "equity_not_meaningful", equityEnd: "2026-03-31" });
    const v = computeValuation({ close: "12", avgPrice: "11", eps: computeTtmEps(f, "2026-05-31"), bvps: b });
    expect(v.pb).toEqual({ value: null, reason: "equity_not_meaningful" });
    expect(v.peTtm.value).toBe("12.0000"); // 12 ÷ 1.00
  });

  it("no equity fact at all is no_equity", () => {
    expect(computeBvps(facts({ [DEI]: [fact(undefined, "2026-04-20", "100")] }))).toMatchObject({ value: null, reason: "no_equity" });
  });

  it("stale cover-page shares (more than 120 days from the equity date) are shares_outstanding_stale (synthetic_stale_shares)", () => {
    expect(computeBvps(loadFacts("synthetic_stale_shares"))).toMatchObject({ value: null, reason: "shares_outstanding_stale", equityEnd: "2026-03-31" });
  });

  it("a zero cover-page count is stale too", () => {
    const f = facts({ [SE]: [fact(undefined, "2026-03-31", "900")], [DEI]: [fact(undefined, "2026-04-20", "0")] });
    expect(computeBvps(f).reason).toBe("shares_outstanding_stale");
  });

  it("falls back to us-gaap:CommonStockSharesOutstanding at the equity date when the cover-page count is stale", () => {
    const f = facts({
      [SE]: [fact(undefined, "2026-03-31", "900")],
      [DEI]: [fact(undefined, "2024-01-31", "80")],
      [CSSO]: [fact(undefined, "2026-03-31", "90")],
    });
    expect(computeBvps(f)).toMatchObject({ value: "10", sharesSource: "us-gaap", sharesEnd: "2026-03-31" });
  });

  it("a us-gaap count dated other than the equity date does not rescue a stale cover-page count", () => {
    const f = facts({
      [SE]: [fact(undefined, "2026-03-31", "900")],
      [DEI]: [fact(undefined, "2024-01-31", "80")],
      [CSSO]: [fact(undefined, "2025-12-31", "90")],
    });
    expect(computeBvps(f).reason).toBe("shares_outstanding_stale");
  });

  it("multi-class issuer: no non-dimensional total in either tag is no_shares_outstanding, never a guess (Simon)", () => {
    // Expected for companies whose share counts are all per class. Simon's 10-Q 0001104659-26-123591 has equity but
    // no usable total, so P/B is null with this reason rather than a wrong number.
    expect(computeBvps(loadFacts("SPG_CIK0001063761"))).toMatchObject({ value: null, reason: "no_shares_outstanding", equityTag: "StockholdersEquity" });
  });
});

describe("valuation", () => {
  it("P/E at the close and at the insider's price, P/B at the close", () => {
    const f = loadFacts("synthetic_fiscal_year_june");
    const v = computeValuation({ close: "20", avgPrice: "17", eps: computeTtmEps(f, "2026-11-15"), bvps: computeBvps(f) });
    // EPS 3.4; equity 170,000,000 ÷ 85,000,000 shares = 2.00 per share
    expect(v.peTtm.value).toBe("5.8824");
    expect(v.peAtInsiderPrice.value).toBe("5.0000");
    expect(v.pb.value).toBe("10.0000");
  });

  it("a missing price is no_price, and missing fundamentals carry their own reason", () => {
    const f = loadFacts("synthetic_three_quarters");
    const v = computeValuation({ close: null, avgPrice: "5", eps: computeTtmEps(f, "2026-05-31"), bvps: computeBvps(f) });
    expect(v.peTtm).toEqual({ value: null, reason: "no_price" });
    expect(v.peAtInsiderPrice).toEqual({ value: null, reason: "insufficient_quarters" });
    expect(v.pb).toEqual({ value: null, reason: "no_price" });
    expect(computeValuation({ close: "5", avgPrice: null, eps: computeTtmEps(f, "2026-05-31"), bvps: computeBvps(f) }).pb.reason).toBe("no_equity");
  });
});

describe("parsing", () => {
  it("rejects a malformed trimmed document with a ZodError", () => {
    expect(() => parseTrimmedFacts({ cik: "1", entityName: "x", tags: {} })).toThrow();
    expect(() => parseTrimmedFacts({ cik: "0000000001", entityName: "x", tags: { a: [{ end: "2026-01-01", val: "abc", form: "10-Q", filed: "2026-01-02", accn: "x" }] } })).toThrow();
  });

  it("every committed fixture parses", () => {
    for (const n of ["ATT_CIK0000732717", "JNJ_CIK0000200406", "MSFT_CIK0000789019", "PG_CIK0000080424", "SPG_CIK0001063761"]) {
      expect(() => loadFacts(n)).not.toThrow();
    }
  });
});
