import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { isLegacyStakeForm, isStakeForm, parseSchedule13 } from "@/lib/sec/sched13-parser";

const xml = (name: string) => readFileSync(join(process.cwd(), "tests", "fixtures", "sched13", name), "utf8");
const ok = (name: string) => {
  const r = parseSchedule13(xml(name));
  if (!r.ok) throw new Error(`${name}: ${r.error}`);
  return r.stake;
};

describe("real filings", () => {
  it("SCHEDULE 13D/A (Pershing Square): header, issuer, six persons, Item 4 excerpt of 500 characters", () => {
    const s = ok("0001140361-26-024479.xml");
    expect(s).toMatchObject({
      formType: "SCHEDULE 13D/A", amendmentNo: "33", issuerCik: "0001981792", issuerName: "Howard Hughes Holdings Inc.",
      cusip: "44267T102", eventDate: "2026-06-04", filerCik: "0001336528",
    });
    expect(s.persons).toHaveLength(6);
    expect(s.persons[0]).toMatchObject({
      cik: "0001336528", name: "Pershing Square Capital Management, L.P.", pctOfClass: "46.7", aggregateShares: "27852064",
      soleVote: "9000000", sharedVote: "0", soleDisp: "9000000", sharedDisp: "18852064",
    });
    expect(s.persons[1]).toMatchObject({ cik: null, pctOfClass: "15.1" }); // reportingPersonNoCIK = Y
    expect(s.item4Excerpt).toHaveLength(500);
    expect(s.item4Excerpt).toMatch(/^Item 4 of the Schedule 13D is hereby amended/);
  });

  it("SCHEDULE 13G/A (Abrams Capital): the 13G element names, no person CIKs, no Item 4 excerpt", () => {
    const s = ok("0001193125-26-349143.xml");
    expect(s).toMatchObject({
      formType: "SCHEDULE 13G/A", amendmentNo: "7", issuerCik: "0001144980", cusip: "043436104", eventDate: "2026-06-30", filerCik: "0001358706",
    });
    expect(s.persons.map((p) => p.pctOfClass)).toEqual(["9.2", "11.1", "11.6", "11.6", "11.6"]);
    expect(s.persons.every((p) => p.cik === null)).toBe(true);
    expect(s.persons[0]).toMatchObject({ aggregateShares: "1716441", soleVote: "0", sharedVote: "1716441", sharedDisp: "1716441" });
    expect(s.item4Excerpt).toBeNull();
  });
});

describe("synthetic filings", () => {
  it.each([
    ["synthetic_13d_new.xml", "SCHEDULE 13D", "9.8", "0009700031"],
    ["synthetic_13d_a_plus2.xml", "SCHEDULE 13D/A", "8", "0009700033"],
    ["synthetic_13d_a_plus03.xml", "SCHEDULE 13D/A", "8.3", "0009700033"],
    ["synthetic_13d_a_below5.xml", "SCHEDULE 13D/A", "4.1", "0009700032"],
    ["synthetic_13g_orig.xml", "SCHEDULE 13G", "5.5", "0009700035"],
    ["synthetic_13g_a.xml", "SCHEDULE 13G/A", "6.1", "0009700035"],
  ])("%s", (file, form, pct, issuer) => {
    const s = ok(file);
    expect(s.formType).toBe(form);
    expect(s.persons[0].pctOfClass).toBe(pct);
    expect(s.issuerCik).toBe(issuer);
    expect(s.cusip).toHaveLength(9);
  });

  it("the joint group keeps every reporting person, with and without a CIK", () => {
    const s = ok("synthetic_13d_joint.xml");
    expect(s.persons.map((p) => [p.cik, p.name, p.pctOfClass])).toEqual([
      ["0009999001", "Sample Activist LP", "9.9"],
      [null, "Sample Activist GP LLC", "11.4"],
      ["0009999002", "Pat Sample", "11.4"],
    ]);
  });

  it("converts the US event date and keeps the amendment number", () => {
    expect(ok("synthetic_13d_a_below5.xml")).toMatchObject({ eventDate: "2026-11-18", amendmentNo: "2" });
  });
});

describe("a surprise is a parse error, never a throw", () => {
  it("malformed XML", () => expect(parseSchedule13(xml("synthetic_13d_malformed.xml"))).toEqual({ ok: false, error: "malformed_xml" }));
  it("a non-numeric percent", () => expect(parseSchedule13(xml("synthetic_13d_bad_percent.xml"))).toEqual({ ok: false, error: "schema" }));
  it("a form type that is not a Schedule 13D/13G", () => {
    expect(parseSchedule13(xml("synthetic_13d_new.xml").replace("SCHEDULE 13D<", "SC 13D<"))).toEqual({ ok: false, error: "form_type" });
  });
  it("a missing issuer CIK", () => {
    expect(parseSchedule13(xml("synthetic_13d_new.xml").replace(/<issuerCIK>.*<\/issuerCIK>/, ""))).toMatchObject({ ok: false });
  });
  it("no reporting persons", () => {
    expect(parseSchedule13(xml("synthetic_13d_new.xml").replace(/<reportingPersons>[\s\S]*<\/reportingPersons>/, ""))).toEqual({ ok: false, error: "no_reporting_persons" });
  });
  it("not XML at all", () => expect(parseSchedule13("")).toMatchObject({ ok: false }));
  it("an unreadable date", () => {
    expect(parseSchedule13(xml("synthetic_13d_new.xml").replace("11/18/2026", "yesterday"))).toMatchObject({ ok: false });
  });
});

it("recognizes the four XML forms and the legacy ones", () => {
  expect(["SCHEDULE 13D", "SCHEDULE 13D/A", "SCHEDULE 13G", "SCHEDULE 13G/A"].every(isStakeForm)).toBe(true);
  expect(isStakeForm("SC 13D")).toBe(false);
  expect(["SC 13D", "SC 13D/A", "SC 13G", "SC 13G/A"].every(isLegacyStakeForm)).toBe(true);
  expect(isLegacyStakeForm("SCHEDULE 13D")).toBe(false);
});
