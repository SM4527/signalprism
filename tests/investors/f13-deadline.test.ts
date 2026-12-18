import { describe, expect, it } from "vitest";
import { FEDERAL_HOLIDAYS, FEDERAL_HOLIDAYS_THROUGH } from "@/lib/sec/federal-holidays";
import { addBusinessDays, deadlineFor, flagFrom, isF13BusinessDay } from "@/lib/investors/f13-deadline";

describe("13F deadlines", () => {
  it("Q3 2026: Sat 2026-11-14 rolls to Mon 2026-11-16", () => {
    expect(deadlineFor("2026-09-30")).toBe("2026-11-16");
    expect(flagFrom("2026-09-30")).toBe("2026-11-19");
  });
  it("Q4 2026: Sun 02-14 and Presidents' Day 02-15 roll to Tue 2027-02-16; flagged from Fri 2027-02-19", () => {
    expect(deadlineFor("2026-12-31")).toBe("2027-02-16");
    expect(flagFrom("2026-12-31")).toBe("2027-02-19");
  });
  it("a deadline on a weekday that is not a holiday stays", () => {
    expect(deadlineFor("2026-03-31")).toBe("2026-05-15"); // Friday
    expect(deadlineFor("2026-06-30")).toBe("2026-08-14"); // Friday
  });
  it("Q4 2027 and the observed New Year 2028 (Fri 2027-12-31) are federal holidays", () => {
    expect(isF13BusinessDay("2027-12-31")).toBe(false);
    expect(isF13BusinessDay("2027-12-24")).toBe(false);
    expect(deadlineFor("2027-12-31")).toBe("2028-02-14");
  });
  it("grace skips weekends and holidays", () => {
    expect(addBusinessDays("2026-07-02", 1)).toBe("2026-07-06"); // 07-03 is the observed Independence Day
    expect(addBusinessDays("2026-11-16", 3)).toBe("2026-11-19");
  });
  it("Good Friday is not a federal holiday (EDGAR is open)", () => {
    expect(isF13BusinessDay("2026-04-03")).toBe(true);
  });
  it("covers 2022-2028 and its end is pinned: extend the table before the year runs out", () => {
    expect(FEDERAL_HOLIDAYS_THROUGH).toBe("2028-12-31");
    for (const y of [2022, 2023, 2024, 2025, 2026, 2027, 2028]) {
      expect([...FEDERAL_HOLIDAYS].filter((d) => d.startsWith(String(y))).length).toBeGreaterThanOrEqual(10);
    }
    expect([...FEDERAL_HOLIDAYS].filter((d) => d > FEDERAL_HOLIDAYS_THROUGH)).toEqual([]);
    // Every holiday is a weekday.
    for (const d of FEDERAL_HOLIDAYS) expect([0, 6]).not.toContain(new Date(`${d}T00:00:00Z`).getUTCDay());
  });
  it("outside the table only weekends count", () => {
    expect(isF13BusinessDay("2030-01-01")).toBe(true);
    expect(isF13BusinessDay("2030-01-05")).toBe(false);
  });
});
