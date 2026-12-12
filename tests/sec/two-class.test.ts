import { describe, expect, it } from "vitest";
import { ingestFiling } from "@/lib/ingest";
import { auditLines } from "@/lib/queries/signals";
import { buildSignals } from "@/lib/signals/signal-builder";
import { setupInvestorDb } from "../investors/helpers";
import { fixtureXml, loadForm4 } from "./fixtures";

const NOW = new Date("2026-11-20T15:00:00Z");
const ISSUER = "0009700061";

function ingest(file: string, accession: string) {
  const db = setupInvestorDb([]);
  db.prepare("INSERT INTO company (cik, ticker, name, active, in_manual, added_at) VALUES (?, 'MRDX-A', 'Meridian Holdings Co', 1, 1, 't')").run(ISSUER);
  const r = ingestFiling(db, { accession, filedAt: "2026-11-19", issuerCik: ISSUER, xml: fixtureXml(file) }, { now: NOW });
  return { db, r };
}

describe("a convertible Class A bought in Table II", () => {
  it("is a purchase: the parser marks both lines, the builder sums them at the Class A price", () => {
    const f = loadForm4("synthetic_two_class_derivative.xml");
    expect(f.lines.filter((l) => l.convertibleBuy)).toHaveLength(2);
    const [s] = buildSignals(f, "2026-11-19");
    expect(s).toMatchObject({ shares: "21", value: "14730000.1", avgPrice: "701428.57619", securityClass: "Class A", nonCommon: false, indirect: true, planKind: null });
  });

  it("pct_increase uses Class A holdings only: the Class B holding row is not added", () => {
    const [s] = buildSignals(loadForm4("synthetic_two_class_derivative.xml"), "2026-11-19");
    // lowest owned_after 229 minus its 1 share: 228 before; the 2,289 Class B shares are a different class
    expect(s.ownedBefore).toBe("228");
    expect(s.pctIncrease).toBe("9.2105");
  });

  it("becomes a signal on the company row, with the class, scored by value, CEO via the remarks title", () => {
    const { db, r } = ingest("synthetic_two_class_derivative.xml", "T2-1");
    expect(r.status).toBe("ok");
    expect(db.prepare("SELECT issuer_cik, value, security_class, shares FROM signal").get()).toEqual({ issuer_cik: ISSUER, value: "14730000.1", security_class: "Class A", shares: "21" });
    expect(db.prepare("SELECT role, officer_title_raw FROM reporting_owner").get()).toEqual({ role: "CEO", officer_title_raw: "See Remarks" });
    const parts = JSON.parse(db.prepare("SELECT score_parts_json FROM signal").pluck().get() as string) as { label: string; points: number }[];
    // Scored by value like any other $14.7M buy: the top value tier (3 points), the CEO role (3 points).
    expect(parts).toEqual(expect.arrayContaining([expect.objectContaining({ label: "CEO", points: 3 }), expect.objectContaining({ points: 3, label: expect.stringMatching(/^\$14\.7M|14/) })]));
  });

  it("is not in the stored-lines list any more; the holding row still is", () => {
    const { db } = ingest("synthetic_two_class_derivative.xml", "T2-1");
    expect(auditLines(db, ISSUER).map((l) => l.why)).toEqual(["holding report, 2289 owned"]);
  });
});

describe("Table II lines that are still not purchases", () => {
  it("an option with a conversion price and dates, a warrant title, a zero price and a sale never make a signal", () => {
    const f = loadForm4("synthetic_two_class_not_purchases.xml");
    expect(f.lines.filter((l) => l.convertibleBuy)).toHaveLength(0);
    expect(buildSignals(f, "2026-11-19")).toEqual([]);
    const { db } = ingest("synthetic_two_class_not_purchases.xml", "T2-2");
    expect(db.prepare("SELECT count(*) FROM signal").pluck().get()).toBe(0);
    expect(auditLines(db, ISSUER)).toHaveLength(4);
  });

  it("the same Class A line without the convertible footnote is not a purchase", () => {
    const xml = fixtureXml("synthetic_two_class_derivative.xml").replaceAll("is convertible at any time", "is held");
    const { db } = (() => {
      const d = setupInvestorDb([]);
      ingestFiling(d, { accession: "T2-3", filedAt: "2026-11-19", issuerCik: ISSUER, xml }, { now: NOW });
      return { db: d };
    })();
    expect(db.prepare("SELECT count(*) FROM signal").pluck().get()).toBe(0);
  });
});

describe("the existing Class B path is unchanged", () => {
  it("a Table I Class B buy is a signal, now carrying its class", () => {
    const [s] = buildSignals(loadForm4("synthetic_two_class_class_b.xml"), "2026-11-19");
    expect(s).toMatchObject({ shares: "100", value: "59412", avgPrice: "594.12", ownedBefore: "1000", pctIncrease: "10", securityClass: "Class B" });
  });
});

describe("See Remarks (7b)", () => {
  it("takes the role from <remarks>; any case; no recognized title keeps OTHER_OFFICER; the raw title stays as filed", () => {
    const ceo = loadForm4("synthetic_two_class_derivative.xml").owners[0];
    expect(ceo).toMatchObject({ role: "CEO", titleRaw: "See Remarks" });
    expect(loadForm4("synthetic_see_remarks_other.xml").owners[0]).toMatchObject({ role: "OTHER_OFFICER", titleRaw: "see remarks" });
    const cfo = fixtureXml("synthetic_see_remarks_other.xml").replace("Senior Vice President, Operations", "Senior Vice President and Chief Financial Officer");
    expect(loadForm4Xml(cfo).owners[0].role).toBe("CFO");
  });

  it("a title that is not See Remarks is never replaced by the remarks", () => {
    const xml = fixtureXml("synthetic_see_remarks_other.xml").replace("<officerTitle>see remarks</officerTitle>", "<officerTitle>Vice President</officerTitle>").replace("Senior Vice President, Operations", "Chief Executive Officer");
    expect(loadForm4Xml(xml).owners[0].role).toBe("OTHER_OFFICER");
  });
});

import { parseForm4 } from "@/lib/sec/form4-parser";
function loadForm4Xml(xml: string) {
  const r = parseForm4(xml);
  if (!r.ok) throw new Error(r.error);
  return r.form4;
}
