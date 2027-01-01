import { describe, expect, it } from "vitest";
import { isExit } from "@/lib/investors/stake-exit";
import { formatStakeAlert, type StakeAlertInput } from "@/lib/notify/format";

const input = (stakePct: string, prevPct: string | null, formType = "SCHEDULE 13D/A"): StakeAlertInput => ({
  investor: "Sample Investor", formType, ticker: "ACME", issuerName: "Acme Corp", stakePct, prevPct, shares: "1234567",
  persons: ["Sample Investor LP"], eventDate: null, filedAt: "2026-12-01", item4: null, heldVia: null, url: "u", priority: 0,
});
const title = (s: StakeAlertInput) => formatStakeAlert(s, "off").title;
const stakeLine = (s: StakeAlertInput) => formatStakeAlert(s, "off").body.split("\n")[2];
const PREFIX = "Sample Investor · 13D/A · ACME · ";

describe("13D/A exit wording", () => {
  it.each([
    ["4.53", "6.28", "exit, now below 5% (6.28% → 4.53%)", "Stake 4.53% (previous 6.28%) · exit, now below 5% · 1,234,567 sh"],
    ["0", "7.27", "exit, now 0% (7.27% → 0%)", "Stake 0% (previous 7.27%) · exit, now 0% · 1,234,567 sh"],
    ["4.1", null, "exit, below 5% (4.1%, previous % not available)", "Stake 4.1% (previous % not available) · exit, below 5% · 1,234,567 sh"],
    ["0", null, "exit, now 0% (previous % not available)", "Stake 0% (previous % not available) · exit, now 0% · 1,234,567 sh"],
    ["3", "4.5", "4.5% → 3%", "Stake 3% (previous 4.5%) · 1,234,567 sh"],
    ["5.0", "5.5", "5.5% → 5.0%", "Stake 5.0% (previous 5.5%) · 1,234,567 sh"],
  ])("%s after %s", (pct, prev, last, line) => {
    expect(title(input(pct, prev))).toBe(PREFIX + last);
    expect(stakeLine(input(pct, prev))).toBe(line);
  });

  it("leaves 13G/A and a new 13D as they were", () => {
    expect(title(input("4.1", "6", "SCHEDULE 13G/A"))).toBe("Sample Investor · 13G/A · ACME · 6% → 4.1%");
    expect(title(input("4.1", null, "SCHEDULE 13D"))).toBe("Sample Investor · new 13D · ACME · 4.1%");
    expect(stakeLine(input("4.1", "6", "SCHEDULE 13G/A"))).not.toContain("exit");
  });

  it("is an exit only from 5% or more, or with no previous %", () => {
    expect(isExit("4.9999", "5")).toBe(true);
    expect(isExit("5", "6")).toBe(false);
    expect(isExit("3", "4.5")).toBe(false);
    expect(isExit("4", null)).toBe(true);
  });
});
