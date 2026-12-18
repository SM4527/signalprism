import { readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { filerEntries } from "@/lib/sec/submissions";

const body = (name: string) => readFileSync(join(process.cwd(), "tests", "fixtures", "submissions", name), "utf8");

it("a real filer list holds Form 4s: 5 in the 12 months before 2026-12-10, newest first in the list", () => {
  const r = filerEntries(body("filer_pershing.json"), "2025-12-10");
  expect(r.form4.map((e) => e.accession)).toEqual([
    "0001140361-26-042135", "0001140361-26-024482", "0001140361-26-016494", "0001140361-26-016490", "0001140361-26-016488",
  ]);
  expect(r.form4.every((e) => e.doc === "form4.xml")).toBe(true); // xslF345X06/ rendering prefix removed
});

it("the whole real list has 131 Form 4 and 4/A rows", () => {
  expect(filerEntries(body("filer_pershing.json"), "1900-01-01").form4).toHaveLength(131);
});

it("records only 13D/13G/13F-HR/13F-NT forms as deferred and ignores the rest", () => {
  const r = filerEntries(body("filer_pershing.json"), "2025-12-10");
  const forms = new Set(r.deferred.map((d) => d.form));
  expect([...forms].every((f) => /^(SCHEDULE 13[DG]|SC 13[DG]|13F-HR|13F-NT)/.test(f))).toBe(true);
  expect(forms.has("SCHEDULE 13D/A")).toBe(true);
  expect(forms.has("13F-HR")).toBe(true);
  for (const f of ["DFAN14A", "425", "13FCONP", "3", "CORRESP"]) expect(forms.has(f), f).toBe(false);
});

it("the sample-activist list yields its Form 4s and deferred filings inside the window only", () => {
  const r = filerEntries(body("CIK0009999001.json"), "2025-10-26");
  expect(r.form4.map((e) => e.accession).sort()).toEqual(["0009990099-26-000002", "0009990099-26-000003", "0009990099-26-000005", "0009990099-26-000007"]);
  expect(r.deferred.map((d) => d.form).sort()).toEqual(["13F-HR", "SC 13G", "SCHEDULE 13D/A"]);
});

it("a surprise shape throws", () => {
  expect(() => filerEntries('{"filings":{}}', "2025-01-01")).toThrow();
});
