import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { NEEDED_TAGS } from "@/lib/sec/companyfacts-schema";
import { trimCompanyFacts } from "@/lib/sec/companyfacts-trim";

const DIR = join(process.cwd(), "tests", "fixtures", "companyfacts");
const raw = (facts: Record<string, unknown>) => ({ cik: 123, entityName: "Raw Test Co", facts });
const fact = (start: string | undefined, end: string, val: unknown, form: string, filed: string, accn = "a-1") => ({ ...(start ? { start } : {}), end, val, accn, fy: 2026, fp: "Q1", form, filed });
const eps = (...f: unknown[]) => ({ units: { "USD/shares": f } });

describe("trimCompanyFacts", () => {
  it("keeps only needed tags, in their one unit, from periodic forms", () => {
    const t = trimCompanyFacts(raw({
      "us-gaap": {
        EarningsPerShareDiluted: { units: { "USD/shares": [fact("2026-01-01", "2026-03-31", 0.5, "10-Q", "2026-05-01"), fact("2026-01-01", "2026-03-31", 0.5, "8-K", "2026-04-20", "a-2")], EUR: [fact("2026-01-01", "2026-03-31", 9, "10-Q", "2026-05-01")] } },
        Revenues: { units: { USD: [fact("2026-01-01", "2026-03-31", 100, "10-Q", "2026-05-01")] } },
      },
      dei: { EntityCommonStockSharesOutstanding: { units: { shares: [fact(undefined, "2026-04-20", 1000, "10-Q", "2026-05-01")] } } },
    }));
    expect(Object.keys(t.tags).sort()).toEqual(["dei:EntityCommonStockSharesOutstanding", "us-gaap:EarningsPerShareDiluted"]);
    expect(t.tags["us-gaap:EarningsPerShareDiluted"]).toHaveLength(1);
    expect(t.cik).toBe("0000000123");
  });

  it("converts values to strings", () => {
    const t = trimCompanyFacts(raw({ "us-gaap": { EarningsPerShareDiluted: eps(fact("2026-01-01", "2026-03-31", 0.62, "10-Q", "2026-05-01")) } }));
    expect(t.tags["us-gaap:EarningsPerShareDiluted"][0].val).toBe("0.62");
  });

  it("keeps one fact per period: the latest filed (a restatement) wins", () => {
    const t = trimCompanyFacts(raw({ "us-gaap": { EarningsPerShareDiluted: eps(
      fact("2026-01-01", "2026-03-31", 0.5, "10-Q", "2026-05-01", "a-1"),
      fact("2026-01-01", "2026-03-31", 0.45, "10-K", "2027-02-01", "a-9"),
      fact("2026-01-01", "2026-03-31", 0.4, "10-Q", "2026-04-01", "a-0"),
    ) } }));
    const kept = t.tags["us-gaap:EarningsPerShareDiluted"];
    expect(kept).toHaveLength(1);
    expect(kept[0]).toMatchObject({ val: "0.45", accn: "a-9" });
  });

  it("drops facts more than 36 months before the newest fact", () => {
    const t = trimCompanyFacts(raw({ "us-gaap": { EarningsPerShareDiluted: eps(
      fact("2022-01-01", "2022-03-31", 1, "10-Q", "2022-05-01"), fact("2026-01-01", "2026-03-31", 2, "10-Q", "2026-05-01"),
    ) } }));
    expect(t.tags["us-gaap:EarningsPerShareDiluted"].map((f) => f.end)).toEqual(["2026-03-31"]);
  });

  it("skips a malformed fact of a needed tag instead of failing, and ignores odd shapes in unneeded tags", () => {
    const t = trimCompanyFacts(raw({ "us-gaap": {
      EarningsPerShareDiluted: eps({ end: "bad" }, fact("2026-01-01", "2026-03-31", 2, "10-Q", "2026-05-01"), { val: "x" }),
      SomethingElse: "not even an object",
    } }));
    expect(t.tags["us-gaap:EarningsPerShareDiluted"]).toHaveLength(1);
  });

  it("a document without a needed tag trims to fewer tags without error; a malformed envelope throws", () => {
    expect(trimCompanyFacts(raw({ "us-gaap": {} })).tags).toEqual({});
    expect(() => trimCompanyFacts({ cik: 1 })).toThrow();
  });

  it("is deterministic: the same input gives the same output", () => {
    const doc = raw({ "us-gaap": { EarningsPerShareDiluted: eps(fact("2026-04-01", "2026-06-30", 2, "10-Q", "2026-08-01"), fact("2026-01-01", "2026-03-31", 1, "10-Q", "2026-05-01")) } });
    expect(JSON.stringify(trimCompanyFacts(doc))).toBe(JSON.stringify(trimCompanyFacts(doc)));
    expect(trimCompanyFacts(doc).tags["us-gaap:EarningsPerShareDiluted"].map((f) => f.end)).toEqual(["2026-03-31", "2026-06-30"]);
  });
});

describe("foreign filers", () => {
  const usd = eps(fact("2026-01-01", "2026-03-31", 0.5, "10-Q", "2026-05-01"));

  it("IFRS facts mark the document foreign", () => {
    const t = trimCompanyFacts(raw({ "ifrs-full": { BasicEarningsLossPerShare: { units: { "TWD/shares": [fact("2026-01-01", "2026-03-31", 4, "6-K", "2026-05-01")] } } } }));
    expect(t.tags).toEqual({});
    expect(t.foreign).toBe(true);
  });

  it("a needed us-gaap tag filed only in another currency marks it foreign", () => {
    const t = trimCompanyFacts(raw({ "us-gaap": { EarningsPerShareDiluted: { units: { "EUR/shares": [fact("2026-01-01", "2026-03-31", 4, "10-Q", "2026-05-01")] } } } }));
    expect(t.tags).toEqual({});
    expect(t.foreign).toBe(true);
  });

  it("a normal US filer, even with an extra non-USD unit on a tag, is not marked", () => {
    const t = trimCompanyFacts(raw({ "us-gaap": { EarningsPerShareDiluted: { units: { "USD/shares": usd.units["USD/shares"], "EUR/shares": usd.units["USD/shares"] } } } }));
    expect(t.foreign).toBeUndefined();
    expect(Object.keys(t.tags)).toEqual(["us-gaap:EarningsPerShareDiluted"]);
    expect(trimCompanyFacts(raw({ "us-gaap": {} })).foreign).toBeUndefined();
  });

  it("the synthetic raw fixture trims to a foreign document with no us-gaap tags", () => {
    const doc = JSON.parse(readFileSync(join(DIR, "synthetic_raw", "foreign_ifrs.json"), "utf8"));
    const t = trimCompanyFacts(doc);
    expect(t).toMatchObject({ cik: "0009100101", foreign: true });
    expect(t.tags).toEqual({}); // 6-K and 20-F facts are not periodic 10-K/10-Q facts
  });
});

describe("committed fixtures", () => {
  const files = readdirSync(DIR).filter((f) => f.endsWith(".json"));

  it("contain only needed tags and stay small", () => {
    expect(files.length).toBeGreaterThanOrEqual(13);
    for (const f of files) {
      const t = JSON.parse(readFileSync(join(DIR, f), "utf8"));
      for (const k of Object.keys(t.tags)) expect(Object.keys(NEEDED_TAGS), `${f}: ${k}`).toContain(k);
      expect(statSync(join(DIR, f)).size, f).toBeLessThan(100 * 1024);
    }
  });

  it("the real ones are what trimming their raw file would give, when the raw file is present", () => {
    const rawDir = join(DIR, "raw");
    let present: string[] = [];
    try { present = readdirSync(rawDir).filter((f) => f.endsWith(".json")); } catch { /* raw files are gitignored */ }
    for (const f of present) {
      const again = JSON.stringify(trimCompanyFacts(JSON.parse(readFileSync(join(rawDir, f), "utf8"))), null, 1) + "\n";
      expect(readFileSync(join(DIR, f), "utf8"), f).toBe(again);
    }
  });
});
