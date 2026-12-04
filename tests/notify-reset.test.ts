import { expect, it } from "vitest";
import { nextMonthlyReset } from "@/lib/notify/reset";

it("keeps a reset that is still ahead", () => {
  expect(nextMonthlyReset("2026-12-01T06:00:00.000Z", new Date("2026-11-20T12:00:00Z"))).toBe("2026-12-01T06:00:00.000Z");
});

it("rolls a reset that has passed forward to the next one, never a date in the past", () => {
  expect(nextMonthlyReset("2026-11-01T06:00:00.000Z", new Date("2026-11-20T12:00:00Z"))).toBe("2026-12-01T06:00:00.000Z");
  expect(nextMonthlyReset("2026-10-01T06:00:00.000Z", new Date("2026-12-04T12:00:00Z"))).toBe("2027-01-01T06:00:00.000Z");
  expect(nextMonthlyReset("2026-12-01T06:00:00.000Z", new Date("2026-12-01T06:00:00Z"))).toBe("2027-01-01T06:00:00.000Z");
});

it("clamps the day for short months and ignores garbage", () => {
  expect(nextMonthlyReset("2026-01-31T00:00:00.000Z", new Date("2026-02-10T00:00:00Z"))).toBe("2026-02-28T00:00:00.000Z");
  expect(nextMonthlyReset("not a date", new Date())).toBe("not a date");
});
