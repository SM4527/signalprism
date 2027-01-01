import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { SourceChips } from "@/components/source-chips";
import { listWatchlist, type CompanyRow } from "@/lib/queries/companies";
import { openDb } from "@/lib/db";
import { upsertCompany } from "@/lib/store/companies";

const base: CompanyRow = {
  cik: "0009000001", ticker: "ACMR", displayTicker: "ACMR", name: "Acme", inDirect: false, inFunds: false, inManual: true, inFundsExposure: false,
  lastFiled: null, lastPolledAt: null, lastError: null, signalCount: 0, otherTickers: [], moreTickers: [],
};
const html = (c: Partial<CompanyRow>) => renderToStaticMarkup(createElement(SourceChips, { c: { ...base, ...c } }));

describe("via funds marker", () => {
  it("shows with its tooltip when exposure is set and funds is not", () => {
    const h = html({ inFundsExposure: true });
    expect(h).toContain("via funds");
    expect(h).toContain("Held through your funds (found by FolioPrism&#x27;s exposure lookup)");
  });
  it("is hidden without the exposure flag", () => {
    expect(html({})).not.toContain("via funds");
  });
  it("is hidden when the company is already a funds source (the chip shows instead)", () => {
    const h = html({ inFundsExposure: true, inFunds: true });
    expect(h).not.toContain("via funds");
    expect(h).toContain(">funds<");
  });
  it("listWatchlist reads the column", () => {
    const db = openDb(":memory:");
    upsertCompany(db, { cik: "0009000001", ticker: "ACMR", name: "Acme", source: "in_manual" }, "2026-01-01");
    db.prepare("UPDATE company SET in_funds_exposure = 1").run();
    expect(listWatchlist(db)[0].inFundsExposure).toBe(true);
  });
});
