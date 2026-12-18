import { describe, expect, it } from "vitest";
import Decimal from "decimal.js";
import { HOLDING_SQL, indexFileNames, infoTableCandidates, isF13InfoTable, isHolding, parseF13InfoTable, parseF13Primary } from "@/lib/sec/f13-parser";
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
      primary: {
        submissionType: "13F-HR", reportType: "HOLDINGS", filerFileNumber: "028-11694", coverManagers: [], includedManagers: [],
        period: "2026-03-31", amendmentType: null, amendmentNo: null, tableEntryTotal: 11, tableValueTotal: "13714299861", summaryTotalsMissing: false,
      },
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
      primary: {
        submissionType: "13F-HR/A", reportType: "HOLDINGS", filerFileNumber: "028-11694", coverManagers: [], includedManagers: [],
        period: "2024-12-31", amendmentType: "NEW HOLDINGS", amendmentNo: "1", tableEntryTotal: 1, tableValueTotal: "46533105", summaryTotalsMissing: false,
      },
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

const DK = "0001595082-26-000027";

describe("the real 13F-HR/A NEW HOLDINGS (Davidson Kempner, 09-30-2025): every row is stored", () => {
  it("holdings are Kellanova (SH) and Steelcase; the put and call rows are stored but are not holdings", () => {
    const r = table(DK);
    if (!r.ok) throw new Error(r.error);
    expect(r.table.holdings).toEqual([
      { cusip: "487836108", cusip6: "487836", nameOfIssuer: expect.any(String), titleOfClass: expect.any(String), valueUsd: "353947468", shares: "4315380" },
      { cusip: "858155203", cusip6: "858155", nameOfIssuer: expect.any(String), titleOfClass: expect.any(String), valueUsd: "15276868", shares: "888190" },
    ]);
    expect(r.table.rows.map((x) => [x.cusip, x.putCall, x.sshPrnType, x.shares, x.valueUsd])).toEqual([
      ["487836108", null, "SH", "4315380", "353947468"],
      ["487836108", "Put", "SH", "1362600", "111760452"],
      ["858155203", null, "SH", "888190", "15276868"],
      ["487836108", "Call", "SH", "104400", "8562888"],
    ]);
    expect(r.table).toMatchObject({ shRows: 2, skippedRows: 2 });
    expect(r.table.rows.filter(isHolding)).toHaveLength(2);
  });
  it("the primary doc is a NEW HOLDINGS amendment, number 1", () => {
    expect(primary(DK)).toMatchObject({ ok: true, primary: { submissionType: "13F-HR/A", period: "2025-09-30", amendmentType: "NEW HOLDINGS", amendmentNo: "1" } });
  });
  it("the SQL fragment names the same two columns as isHolding", () => {
    expect(HOLDING_SQL).toBe("ssh_prn_type = 'SH' AND put_call IS NULL");
  });
});

describe("synthetic cases", () => {
  it("stores every row: SH rows sum per (cusip, put/call, SH/PRN), the PRN row is a row but not a holding", () => {
    const r = table("synthetic_hr_mixed");
    if (!r.ok) throw new Error(r.error);
    const prn = r.table.rows.filter((x) => x.sshPrnType === "PRN");
    expect(prn.map((x) => [x.cusip, x.putCall])).toEqual([["300000AB1", null]]);
    expect(isHolding(prn[0])).toBe(false);
    const bfld = r.table.rows.filter((x) => x.cusip === "096710107").map((x) => [x.putCall, x.sshPrnType, x.shares]);
    expect(bfld).toEqual(expect.arrayContaining([[null, "SH", "125000"], ["Put", "SH", expect.any(String)]]));
    expect(r.table.rows).toHaveLength(r.table.holdings.length + 2);
  });
  it("an unknown put/call value skips that row (not stored, not a holding), counts it, and does not fail the table", () => {
    const base = table("synthetic_hr_mixed");
    const xml = f13Xml("synthetic_hr_mixed", "infotable.xml").replace("<putCall>Put</putCall>", "<putCall>Straddle</putCall>");
    const r = parseF13InfoTable(xml);
    if (!r.ok || !base.ok) throw new Error("parse");
    expect(r.table.holdings).toEqual(base.table.holdings); // holdings intact
    expect(r.table.unknownPutCallRows).toBe(1);
    expect(r.table.skippedRows).toBe(base.table.skippedRows); // the put row (now unknown) and the PRN row
    expect(r.table.rows).toHaveLength(base.table.rows.length - 1); // the unknown row is not stored
    expect(r.table.rows.some((x) => x.putCall !== null)).toBe(false);
    expect(base.table.unknownPutCallRows).toBe(0);
  });

  describe("putCall is trimmed and case-insensitive", () => {
    const put = (v: string) => {
      const r = parseF13InfoTable(f13Xml("synthetic_hr_mixed", "infotable.xml").replace("<putCall>Put</putCall>", `<putCall>${v}</putCall>`));
      if (!r.ok) throw new Error(r.error);
      return r.table;
    };
    const optionRows = (t: ReturnType<typeof put>) => t.rows.filter((x) => x.cusip === "096710107" && x.putCall !== null).map((x) => [x.putCall, x.sshPrnType, x.shares]);
    it.each([["PUT", "Put"], ["put", "Put"], [" Put ", "Put"], [" Call ", "Call"], ["CALL", "Call"]])("%j is stored as %s and is not a holding", (raw, stored) => {
      const t = put(raw);
      expect(optionRows(t)).toEqual([[stored, "SH", "60000"]]);
      expect(t.holdings.find((h) => h.cusip === "096710107")).toMatchObject({ shares: "125000" }); // the option shares are not added
      expect(t.unknownPutCallRows).toBe(0);
    });
    it.each([[""], ["   "]])("an empty putCall %j on an SH row is no put/call: the row is a holding", (raw) => {
      const t = put(raw);
      expect(optionRows(t)).toEqual([]);
      expect(t.holdings.find((h) => h.cusip === "096710107")).toMatchObject({ shares: "185000", valueUsd: "3400000" }); // 125,000 + 60,000
      expect(t.skippedRows).toBe(1); // only the PRN row
    });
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

  it("an empty summaryPage (every child an empty element) is read: a NOTICE with no totals, no error", () => {
    const r = primary("synthetic_nt_empty_summary");
    if (!r.ok) throw new Error(r.error);
    expect(r.primary).toMatchObject({ reportType: "NOTICE", tableEntryTotal: null, tableValueTotal: null, summaryTotalsMissing: false });
    expect(r.primary.coverManagers).toEqual([{ name: "Sample Activist Advisers LLC", cik: "0009999002", fileNumber: "028-99002" }]);
    const bare = f13Xml("synthetic_nt_empty_summary", "primary_doc.xml").replace(/<summaryPage>.*<\/summaryPage>/, "<summaryPage/>");
    expect(parseF13Primary(bare).ok).toBe(true);
  });

  it("a holdings report with empty or whitespace summary totals is read and flagged, never failed", () => {
    for (const summary of ["<tableEntryTotal/><tableValueTotal/>", "<tableEntryTotal> </tableEntryTotal><tableValueTotal>  </tableValueTotal>"]) {
      const x = f13Xml(REAL, "primary_doc.xml").replace(/<tableEntryTotal>[\s\S]*?<\/tableValueTotal>/, summary);
      const r = parseF13Primary(x);
      if (!r.ok) throw new Error(r.error);
      expect(r.primary).toMatchObject({ reportType: "HOLDINGS", tableEntryTotal: null, tableValueTotal: null, summaryTotalsMissing: true });
    }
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
