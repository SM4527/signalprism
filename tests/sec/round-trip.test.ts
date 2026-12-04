import { describe, expect, it } from "vitest";
import { parseForm4 } from "@/lib/sec/form4-parser";
import { buildSignals } from "@/lib/signals/signal-builder";
import { fixtureXml, loadForm4 } from "./fixtures";

const one = (file: string, filedAt = "2026-11-19") => {
  const s = buildSignals(loadForm4(file), filedAt);
  expect(s).toHaveLength(1);
  return s[0];
};

/** The same fixture with the S line's share count replaced (the made-up threshold fixture sells 9,000 of 10,000). */
const withSold = (file: string, sold: string) => {
  const r = parseForm4(fixtureXml(file).replace("<value>9000</value>", `<value>${sold}</value>`));
  if (!r.ok) throw new Error(r.error);
  return buildSignals(r.form4, "2026-11-19")[0];
};

describe("round trips (same-day buy and sale in one filing)", () => {
  it("a 10% owner buying and selling equal shares the same day is a round trip", () => {
    const s = one("synthetic_round_trip_10pct.xml");
    expect(s).toMatchObject({ roundTrip: true, soldSameDayShares: "50000", shares: "50000" });
    expect(s.owner.role).toBe("HOLDER_10PCT");
  });

  it("buying 10,000 and selling 3,000 is not a round trip, and the sale is recorded", () => {
    expect(one("synthetic_partial_sale.xml")).toMatchObject({ roundTrip: false, soldSameDayShares: "3000", shares: "10000" });
  });

  it("a sale on a different transaction date does not count", () => {
    expect(one("synthetic_sale_next_day.xml")).toMatchObject({ roundTrip: false, soldSameDayShares: "0" });
  });

  it("the rule is role-agnostic: a CEO round trip is flagged too", () => {
    const s = one("synthetic_round_trip_ceo.xml");
    expect(s.owner.role).toBe("CEO");
    expect(s).toMatchObject({ roundTrip: true, soldSameDayShares: "30000" });
  });

  it("the ratio is inclusive: selling exactly 0.9 x bought flags, one share less does not", () => {
    expect(one("synthetic_round_trip_threshold.xml")).toMatchObject({ roundTrip: true, soldSameDayShares: "9000" });
    expect(withSold("synthetic_round_trip_threshold.xml", "8999")).toMatchObject({ roundTrip: false, soldSameDayShares: "8999" });
  });

  it("selling more than was bought is a round trip", () => {
    expect(withSold("synthetic_round_trip_threshold.xml", "12000")).toMatchObject({ roundTrip: true, soldSameDayShares: "12000" });
  });

  it("an S line without a price still counts by its shares", () => {
    const form = loadForm4("synthetic_round_trip_no_price.xml");
    expect(form.lines.find((l) => l.code === "S")?.price).toBeNull();
    expect(buildSignals(form, "2026-11-19")[0]).toMatchObject({ roundTrip: true, soldSameDayShares: "40000" });
  });

  it("a filing with no sale is not a round trip and records 0", () => {
    expect(buildSignals(loadForm4("synthetic_ceo_multi_p.xml"), "2026-11-06")[0]).toMatchObject({ roundTrip: false, soldSameDayShares: "0" });
  });
});
