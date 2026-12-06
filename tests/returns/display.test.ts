import { describe, expect, it } from "vitest";
import { excessClass, fmtExcess, fmtReturn, horizonCell, notEligibleText, RETURN_REASON_TEXT, WAITING_FOR_BASE, waitingText } from "@/lib/returns/display";
import type { ReturnReason } from "@/lib/returns/types";
import type { HorizonView, ReturnsView } from "@/lib/returns/view";

const h = (o: Partial<HorizonView> = {}): HorizonView => ({
  days: 30, status: "ok", reason: null, targetDate: "2026-09-16", priceDate: "2026-09-16", retPct: "6.1250", benchRetPct: "1.9030", excessPp: "4.2220", ...o,
});
const view = (...horizons: HorizonView[]): ReturnsView => ({ benchmark: "SPY", baseDate: "2026-08-17", horizons });
const plain = { planKind: null, roundTrip: false };

describe("fmtExcess and excessClass work on the same rounded value", () => {
  it("+0.03 and -0.04 both show 0.0 and are muted", () => {
    for (const v of ["0.03", "-0.04", "0.0000", "-0.0000", "-0.0499"]) {
      expect(fmtExcess(v), v).toBe("0.0");
      expect(excessClass(v), v).toBe("text-muted-foreground");
    }
  });
  it("rounds half up away from zero, with sign and colour", () => {
    expect(fmtExcess("0.05")).toBe("+0.1");
    expect(excessClass("0.05")).toBe("text-emerald-400");
    expect(fmtExcess("-0.05")).toBe("-0.1");
    expect(excessClass("-0.05")).toBe("text-red-400");
    expect(fmtExcess("4.2220")).toBe("+4.2");
    expect(fmtExcess("-1.2999")).toBe("-1.3");
  });
  it("never produces -0.0 anywhere", () => {
    for (const v of ["-0.01", "-0.049", "-0.0001"]) {
      expect(fmtExcess(v)).not.toContain("-0.0");
      expect(fmtReturn(v)).not.toContain("-0.0");
    }
  });
  it("labels a return as a signed percent", () => {
    expect(fmtReturn("6.1250")).toBe("+6.1%");
    expect(fmtReturn("-20")).toBe("-20.0%");
  });
});

describe("horizonCell", () => {
  it("ok: signed excess, colour and a price-return tooltip with the dates", () => {
    const c = horizonCell(view(h()), 30, plain);
    expect(c).toMatchObject({ text: "+4.2", className: "text-emerald-400" });
    expect(c.title).toContain("price return");
    expect(c.title).toContain("dividends excluded");
    expect(c.title).toContain("2026-08-17");
    expect(c.title).toContain("2026-09-16");
    expect(c.title).toContain("SPY");
  });
  it("pending shows an ellipsis and the wait date", () => {
    expect(horizonCell(view(h({ status: "pending", excessPp: null, priceDate: null })), 30, plain)).toMatchObject({ text: "…", title: "waiting for 2026-09-16" });
  });
  it("pending with no base date yet says it waits for the first close after the filing, not for data", () => {
    const none = { ...view(h({ status: "pending", excessPp: null, priceDate: null, targetDate: null })), baseDate: null };
    expect(horizonCell(none, 30, plain)).toMatchObject({ text: "…", title: "waiting for the first close after the filing" });
    expect(waitingText(none, none.horizons[0])).toBe(WAITING_FOR_BASE);
    expect(WAITING_FOR_BASE).not.toContain("data");
    // A known base date gives a dated wait; a missing target date alone also falls back to the first-close wording.
    expect(waitingText(view(h()), h({ targetDate: "2026-09-16" }))).toBe("waiting for 2026-09-16");
    expect(waitingText(view(h()), h({ targetDate: null }))).toBe(WAITING_FOR_BASE);
  });
  it("unavailable shows a dash with the reason in plain words, for all five reasons", () => {
    for (const reason of Object.keys(RETURN_REASON_TEXT) as ReturnReason[]) {
      const c = horizonCell(view(h({ status: "unavailable", reason, excessPp: null })), 30, plain);
      expect(c.text).toBe("—");
      expect(c.title).toBe(RETURN_REASON_TEXT[reason]);
      expect(c.title.length).toBeGreaterThan(15);
    }
  });
  it("no returns: a dash with the reason it has none", () => {
    expect(horizonCell(null, 30, { planKind: "espp", roundTrip: false })).toMatchObject({ text: "—", title: "plan purchase: no returns" });
    expect(horizonCell(null, 30, { planKind: null, roundTrip: true }).title).toBe("round trip: no returns");
    expect(horizonCell(null, 30, plain).title).toBe("no returns row yet");
    expect(notEligibleText({ planKind: "10b5-1", roundTrip: true })).toBe("plan purchase: no returns");
  });
  it("a horizon that is not stored is a dash", () => {
    expect(horizonCell(view(h()), 90, plain).text).toBe("—");
  });
});
