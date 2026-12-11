import { describe, expect, it } from "vitest";
import Decimal from "decimal.js";
import { indexFileNames, infoTableCandidates, isF13InfoTable, parseF13InfoTable, parseF13Primary } from "@/lib/sec/f13-parser";
import { f13Xml } from "../investors/helpers";

const REAL = "0001172661-26-002336";
const REAL_A = "0001172661-25-001497";
const primary = (d: string) => parseF13Primary(f13Xml(d, "primary_doc.xml"));
const table = (d: string) => parseF13InfoTable(f13Xml(d, "infotable.xml"));
const err = (r: { ok: boolean; error?: string }) => (r.ok ? null : r.error);

describe("the real 13F-HR (Pershing Square, 03-31-2026)", () => {
  it("primary doc: period, original form, no amendment, summary totals", () => {
    const r = primary(REAL);
    expect(r).toEqual({
      ok: true,
      primary: { submissionType: "13F-HR", period: "2026-03-31", amendmentType: null, amendmentNo: null, tableEntryTotal: 11, tableValueTotal: "13714299861" },
    });
  });

  it("information table: 11 SH rows, value in whole dollars, sum equals the filing's own total", () => {
    const r = table(REAL);
    if (!r.ok) throw new Error(r.error);
    expect(r.table).toMatchObject({ shRows: 11, skippedRows: 0 });
    expect(r.table.holdings).toHaveLength(11);
    expect(r.table.holdings.reduce((n, h) => n.plus(h.valueUsd), new Decimal(0)).toString()).toBe("13714299861");
    const amazon = r.table.holdings.find((h) => h.cusip === "023135106")!;
    expect(amazon).toMatchObject({ cusip6: "023135", nameOfIssuer: "AMAZON COM INC", titleOfClass: "COM", valueUsd: "2385104083", shares: "11451981" });
    // Two Alphabet classes are two CUSIPs of one issuer: kept apart at 9 characters, together at 6.
    expect(r.table.holdings.filter((h) => h.cusip6 === "02079K").map((h) => h.cusip).sort()).toEqual(["02079K107", "02079K305"]);
    // Largest value first.
    const values = r.table.holdings.map((h) => new Decimal(h.valueUsd));
    expect(values).toEqual([...values].sort((a, b) => b.cmp(a)));
  });
});

describe("the real 13F-HR/A (NEW HOLDINGS, 12-31-2024)", () => {
  it("reads isAmendment, amendmentNo and amendmentInfo/amendmentType", () => {
    expect(primary(REAL_A)).toEqual({
      ok: true,
      primary: { submissionType: "13F-HR/A", period: "2024-12-31", amendmentType: "NEW HOLDINGS", amendmentNo: "1", tableEntryTotal: 1, tableValueTotal: "46533105" },
    });
  });
  it("its one-row table parses and matches the summary", () => {
    const r = table(REAL_A);
    if (!r.ok) throw new Error(r.error);
    expect(r.table.holdings).toEqual([
      { cusip: "42806J700", cusip6: "42806J", nameOfIssuer: "HERTZ GLOBAL HLDGS INC", titleOfClass: "COM NEW", valueUsd: "46533105", shares: "12713963" },
    ]);
  });
});

describe("synthetic cases", () => {
  it("aggregates SH rows per CUSIP and skips put/call and PRN rows", () => {
    const r = table("synthetic_hr_mixed");
    if (!r.ok) throw new Error(r.error);
    expect(r.table).toMatchObject({ shRows: 6, skippedRows: 2 });
    const bfld = r.table.holdings.filter((h) => h.cusip === "096710107");
    expect(bfld).toEqual([expect.objectContaining({ valueUsd: "2500000", shares: "125000" })]); // 2,000,000 + 500,000; the put row is not counted
    expect(r.table.holdings.find((h) => h.cusip === "300000AB1")).toBeUndefined(); // PRN
    expect(r.table.holdings).toHaveLength(5);
  });

  it("a RESTATEMENT is read as such, with its own table", () => {
    const p = primary("synthetic_hra_restatement");
    expect(p).toMatchObject({ ok: true, primary: { submissionType: "13F-HR/A", amendmentType: "RESTATEMENT", period: "2026-09-30" } });
    const t = table("synthetic_hra_restatement");
    expect(t.ok && t.table.holdings.find((h) => h.cusip === "096710107")).toMatchObject({ shares: "150000", valueUsd: "3000000" });
  });

  it("NEW HOLDINGS amendment parses", () => {
    expect(primary("synthetic_hra_new_holdings")).toMatchObject({ ok: true, primary: { amendmentType: "NEW HOLDINGS", tableEntryTotal: 1 } });
  });

  it("rejects a period before 2022-12-31 (values were in thousands)", () => {
    expect(err(primary("synthetic_hr_pre2023"))).toBe("period_too_old");
  });

  it("an unknown amendment type is a parse error; so is an amendment type on an original", () => {
    expect(err(primary("synthetic_hra_bad_type"))).toBe("amendment_type");
    const orig = f13Xml(REAL, "primary_doc.xml").replace("<isAmendment>false</isAmendment>", "<amendmentInfo><amendmentType>RESTATEMENT</amendmentType></amendmentInfo>");
    expect(err(parseF13Primary(orig))).toBe("amendment_type");
  });

  it("a 13F-HR/A without an amendment type is a parse error", () => {
    const x = f13Xml(REAL_A, "primary_doc.xml").replace(/<amendmentInfo>[\s\S]*?<\/amendmentInfo>/, "");
    expect(err(parseF13Primary(x))).toBe("amendment_type");
  });

  it("surprises become parse errors, never throws", () => {
    expect(err(primary("synthetic_malformed_primary"))).toBe("malformed_xml");
    expect(err(table("synthetic_malformed_infotable"))).toBe("malformed_xml");
    expect(err(table("synthetic_hr_bad_value"))).toBe("number");
    expect(err(table("synthetic_hr_bad_cusip"))).toBe("cusip");
    expect(err(parseF13Primary("<a/>"))).toBe("schema");
    expect(err(parseF13Primary(f13Xml(REAL, "primary_doc.xml").replace("13F-HR", "10-K")))).toBe("form_type");
    expect(err(parseF13Primary(f13Xml(REAL, "primary_doc.xml").replace("03-31-2026</periodOfReport>", "13-45-2026</periodOfReport>")))).toBe("period");
    expect(err(parseF13Primary(f13Xml(REAL, "primary_doc.xml").replace("<tableValueTotal>13714299861", "<tableValueTotal>13,7")))).toBe("summary");
    expect(err(parseF13InfoTable("<informationTable><infoTable><nameOfIssuer>X</nameOfIssuer></infoTable></informationTable>"))).toBe("schema");
    expect(err(parseF13InfoTable("not xml"))).toBe("malformed_xml");
  });

  it("an empty information table is a surprise (a parse error)", () => {
    expect(err(parseF13InfoTable("<informationTable></informationTable>"))).toBe("schema");
  });
});

describe("filing index helpers", () => {
  it("lists names, picks XML candidates other than the primary doc, recognises an information table", () => {
    const body = JSON.stringify({ directory: { item: [{ name: "primary_doc.xml" }, { name: "0001172661-26-002336-index.htm" }, { name: "infotable.xml" }, { name: "form13fInfoTable.xml" }] } });
    expect(infoTableCandidates(indexFileNames(body))).toEqual(["form13fInfoTable.xml", "infotable.xml"]);
    expect(isF13InfoTable(f13Xml(REAL, "infotable.xml"))).toBe(true);
    expect(isF13InfoTable(f13Xml(REAL, "primary_doc.xml"))).toBe(false);
    expect(isF13InfoTable("<<<")).toBe(false);
    expect(() => indexFileNames("{}")).toThrow();
  });
});
