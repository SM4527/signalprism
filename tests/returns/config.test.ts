import { describe, expect, it } from "vitest";
import { loadConfig } from "@/lib/config";

describe("returns config", () => {
  it("defaults to 30,90, SPY and a 120 s budget", () => {
    const c = loadConfig({});
    expect(c.RETURN_HORIZONS).toEqual([30, 90]);
    expect(c.RETURN_BENCHMARK).toBe("SPY");
    expect(c.RETURNS_JOB_BUDGET_MS).toBe(120_000);
  });

  it("sorts and de-duplicates horizons and upper-cases the benchmark", () => {
    const c = loadConfig({ RETURN_HORIZONS: "90, 30,30", RETURN_BENCHMARK: " spy ", RETURNS_JOB_BUDGET_MS: "5000" });
    expect(c.RETURN_HORIZONS).toEqual([30, 90]);
    expect(c.RETURN_BENCHMARK).toBe("SPY");
    expect(c.RETURNS_JOB_BUDGET_MS).toBe(5000);
  });

  it("refuses bad horizons", () => {
    for (const v of ["", "abc", "30,0", "-5", "30.5", "30,,90"]) expect(() => loadConfig({ RETURN_HORIZONS: v }), v).toThrow();
  });
});
