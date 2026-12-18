import Decimal from "decimal.js";
import { describe, expect, it } from "vitest";
import { removeExclusion } from "@/lib/investors/admin";
import { setManualCusip } from "@/lib/investors/cusip";
import { diffPositions, nextQuarterEnd, previousQuarterEnd, recomputeF13Changes, valueUnitsLookOff, type PositionIn } from "@/lib/investors/f13-changes";
import { ingestF13Filing } from "@/lib/investors/f13-ingest";
import { ACTIVIST_CIK, SMPLX_CIK, f13Xml, investorId, setupInvestorDb, type Db } from "./helpers";

const NOW = new Date("2026-11-26T15:00:00Z");

const pos = (cusip: string, name: string, shares: number, value: number, o: { pct?: string; cik?: string | null } = {}): PositionIn => ({
  cusip, name, shares: String(shares), value: String(value), pct: o.pct ?? "1.0000", issuerCik: o.cik ?? null,
});
const byCusip = (rows: ReturnType<typeof diffPositions>, cusip: string) => rows.find((r) => r.cusip === cusip)!;

describe("diffPositions: kinds from shares", () => {
  it("new, exited, added, trimmed, unchanged (under 0.5% is unchanged)", () => {
    const prev = [pos("A", "A CO", 1000, 10000), pos("B", "B CO", 1000, 10000), pos("C", "C CO", 1000, 10000), pos("D", "D CO", 1000, 10000), pos("E", "E CO", 1000, 10000)];
    const now = [pos("A", "A CO", 1100, 10000), pos("B", "B CO", 500, 5000), pos("C", "C CO", 1004, 10000), pos("D", "D CO", 1000, 99999), pos("F", "F CO", 70, 700)];
    const rows = diffPositions(prev, now);
    expect(rows.map((r) => [r.cusip, r.kind])).toEqual([["A", "added"], ["B", "trimmed"], ["C", "unchanged"], ["D", "unchanged"], ["E", "exited"], ["F", "new"]]);
    expect(byCusip(rows, "A")).toMatchObject({ sharesChange: "100", sharesChangePct: "10.0000", sharesPrev: "1000", sharesNow: "1100" });
    expect(byCusip(rows, "B")).toMatchObject({ sharesChange: "-500", sharesChangePct: "-50.0000" });
    expect(byCusip(rows, "E")).toMatchObject({ sharesNow: null, sharesChange: "-1000", valueNow: null, pctNow: null });
    expect(byCusip(rows, "F")).toMatchObject({ sharesPrev: null, sharesChange: "70", sharesChangePct: null, valuePrev: null });
  });

  it("value never decides the kind (D: value x10, shares equal)", () => {
    expect(byCusip(diffPositions([pos("D", "D", 1000, 1000)], [pos("D", "D", 1000, 10000)]), "D").kind).toBe("unchanged");
  });

  it("in_summary: all new/exited; added/trimmed at 10% or 5% of the book in either period; unchanged never", () => {
    const prev = [pos("A", "A", 1000, 1, { pct: "1.0000" }), pos("B", "B", 1000, 1, { pct: "1.0000" }), pos("C", "C", 1000, 1, { pct: "6.0000" }), pos("X", "X", 10, 1)];
    const now = [pos("A", "A", 1100, 1), pos("B", "B", 1090, 1), pos("C", "C", 1050, 1, { pct: "6.0000" }), pos("N", "N", 1, 1)];
    const rows = diffPositions(prev, now);
    expect(rows.map((r) => [r.cusip, r.inSummary])).toEqual([["A", true], ["B", false], ["C", true], ["N", true], ["X", true]]);
  });
});

describe("diffPositions: splits (plan 6.3)", () => {
  it("a 10-for-1 split is unchanged and says so", () => {
    const [r] = diffPositions([pos("Z", "Z", 10000, 2000000)], [pos("Z", "Z", 100000, 2100000)]);
    expect(r).toMatchObject({ kind: "unchanged", splitRatio: "10-for-1", sharesChange: "0", note: null });
  });

  it("a split plus a small add inside the 3% tolerance: measured on the split-adjusted shares", () => {
    const [r] = diffPositions([pos("Z", "Z", 10000, 2000000)], [pos("Z", "Z", 102000, 2142000)]);
    expect(r).toMatchObject({ kind: "added", splitRatio: "10-for-1", sharesChange: "2000", sharesChangePct: "2.0000" });
  });

  it("2-for-1 plus a 10% add (outside the share tolerance): a plain change, with a note that the price suggests a split", () => {
    const [r] = diffPositions([pos("S", "S", 10000, 1000000)], [pos("S", "S", 22000, 1210000)]);
    expect(r).toMatchObject({ kind: "added", splitRatio: null, sharesChangePct: "120.0000", note: "share count ×2.20; price suggests 2-for-1 split; check" });
  });

  it("a 1-for-20 reverse split", () => {
    const [r] = diffPositions([pos("R", "R", 400000, 800000)], [pos("R", "R", 20000, 780000)]);
    expect(r).toMatchObject({ kind: "unchanged", splitRatio: "1-for-20" });
  });

  it("a share jump with a steady price is a real purchase, not a split", () => {
    const [r] = diffPositions([pos("P", "P", 10000, 2000000)], [pos("P", "P", 100000, 20000000)]);
    expect(r).toMatchObject({ kind: "added", splitRatio: null, sharesChangePct: "900.0000", note: null });
  });

  it("another followed investor that shows no split: plain change with a note", () => {
    const rows = diffPositions([pos("Z", "Z", 10000, 2000000)], [pos("Z", "Z", 100000, 2100000)], { others: () => [{ prev: "5000", now: "5000" }] });
    expect(rows[0]).toMatchObject({ kind: "added", splitRatio: null, note: "share count ×10 (possible split; check)" });
  });

  it("another investor with the same ratio confirms it", () => {
    const rows = diffPositions([pos("Z", "Z", 10000, 2000000)], [pos("Z", "Z", 100000, 2100000)], { others: () => [{ prev: "5000", now: "50000" }] });
    expect(rows[0]).toMatchObject({ kind: "unchanged", splitRatio: "10-for-1" });
  });

  it("value units off: no split is declared", () => {
    const rows = diffPositions([pos("Z", "Z", 10000, 2000000)], [pos("Z", "Z", 100000, 2100000)], { valueUnitsOff: true });
    expect(rows[0]).toMatchObject({ kind: "added", splitRatio: null });
  });
});

describe("diffPositions: CUSIP changes (plan 6.4)", () => {
  it("pairs by issuer CIK", () => {
    const rows = diffPositions([pos("OLD", "THETA OLD", 50000, 500000, { cik: "0000000777" })], [pos("NEW", "THETA NEW", 60000, 600000, { cik: "0000000777" })]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ cusip: "NEW", previousCusip: "OLD", kind: "added", sharesChangePct: "20.0000", note: "CUSIP changed" });
  });

  it("pairs by exact normalized name when unresolved, applying the split check", () => {
    const rows = diffPositions([pos("OLD", "ETA REVERSE INC", 400000, 800000)], [pos("NEW", "Eta Reverse Corp", 20000, 780000)]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ previousCusip: "OLD", kind: "unchanged", splitRatio: "1-for-20", note: "CUSIP changed" });
  });

  it("never pairs two different known issuers by name, or an ambiguous pair", () => {
    expect(diffPositions([pos("A", "X CO", 1, 1, { cik: "0000000001" })], [pos("B", "X CO", 1, 1, { cik: "0000000002" })]).map((r) => r.kind)).toEqual(["exited", "new"]);
    const amb = diffPositions([pos("A1", "X CO", 1, 1), pos("A2", "X CO", 1, 1)], [pos("B", "X CO", 1, 1)]);
    expect(amb.map((r) => r.kind).sort()).toEqual(["exited", "exited", "new"]);
  });

  it("two classes held in both periods stay separate rows", () => {
    const rows = diffPositions([pos("G", "G CL A", 100, 100), pos("H", "G CL C", 100, 100)], [pos("G", "G CL A", 100, 100), pos("H", "G CL C", 120, 120)]);
    expect(rows.map((r) => [r.cusip, r.kind, r.previousCusip])).toEqual([["G", "unchanged", null], ["H", "added", null]]);
  });
});

describe("diffPositions: seams and flags", () => {
  it("excluded issuers are diffed and shown but never in a summary", () => {
    const rows = diffPositions([pos("A", "A", 10, 1, { cik: "0000000009" })], [pos("N", "N", 10, 1, { cik: "0000000009" })], { isExcluded: (c) => c === "0000000009" });
    expect(rows.every((r) => r.excluded && !r.inSummary)).toBe(true);
  });

  it("an exited position of a missing filer is not_reported, never exited", () => {
    const [r] = diffPositions([pos("A", "A", 10, 1)], [], { notReported: new Set(["A"]) });
    expect(r).toMatchObject({ kind: "not_reported", inSummary: false });
  });

  const d = (shares: number, value: number) => ({ cusip: "", shares: new Decimal(shares), value: new Decimal(value) });
  it("valueUnitsLookOff: every common position about 1000x, at least two", () => {
    const p = (c: string, s: number, v: number) => ({ ...d(s, v), cusip: c });
    expect(valueUnitsLookOff([p("A", 100, 100000), p("B", 10, 5000)], [p("A", 100, 100), p("B", 10, 5)])).toBe(true);
    expect(valueUnitsLookOff([p("A", 100, 100), p("B", 10, 5)], [p("A", 100, 100000), p("B", 10, 5000)])).toBe(true);
    expect(valueUnitsLookOff([p("A", 100, 100000)], [p("A", 100, 100)])).toBe(false); // one position is not enough
    expect(valueUnitsLookOff([p("A", 100, 100000), p("B", 10, 5000)], [p("A", 100, 100), p("B", 10, 5000)])).toBe(false); // B is normal
  });

  it("quarter helpers", () => {
    expect(previousQuarterEnd("2026-03-31")).toBe("2025-12-31");
    expect(nextQuarterEnd("2025-12-31")).toBe("2026-03-31");
    expect(previousQuarterEnd("2026-09-30")).toBe("2026-06-30");
    expect(previousQuarterEnd("2026-09-29")).toBeNull();
  });
});

function put(db: Db, dir: string, accession: string, filedAt: string, period?: string) {
  const sub = (x: string) => (period ? x.replace(/\d{2}-\d{2}-\d{4}/g, period) : x);
  return ingestF13Filing(
    db,
    { accession, filerCik: ACTIVIST_CIK, investorId: investorId(db), filedAt, primaryXml: sub(f13Xml(dir, "primary_doc.xml")), infoTableXml: sub(f13Xml(dir, "infotable.xml")) },
    NOW,
  );
}
const changes = (db: Db, period = "2026-09-30") =>
  db
    .prepare(
      `SELECT cusip, previous_cusip AS prevCusip, kind, shares_change AS chg, split_ratio AS split, note, excluded, in_summary AS inSummary, prev_period AS prevPeriod
       FROM f13_change WHERE investor_id = ? AND period = ? ORDER BY cusip`,
    )
    .all(investorId(db), period) as { cusip: string; prevCusip: string | null; kind: string; chg: string; split: string | null; note: string | null; excluded: number; inSummary: number; prevPeriod: string }[];
const two = () => {
  const db = setupInvestorDb();
  db.prepare("INSERT INTO ticker_map (ticker, cik, name, updated_at) VALUES ('THTA', '0009000777', 'Theta Name Holdings Inc', 't')").run();
  put(db, "synthetic_chg_prev", "P-1", "2026-08-10");
  put(db, "synthetic_chg_now", "N-1", "2026-11-10");
  return db;
};

describe("recomputeF13Changes (stored quarters)", () => {
  it("diffs the quarter against the previous calendar quarter, every kind", () => {
    const db = two();
    const rows = changes(db);
    expect(rows.every((r) => r.prevPeriod === "2026-06-30")).toBe(true);
    const k = Object.fromEntries(rows.map((r) => [r.cusip, r]));
    expect(k["111111101"]).toMatchObject({ kind: "unchanged" });
    expect(k["222222201"]).toMatchObject({ kind: "added", chg: "50000", inSummary: 1 });
    expect(k["333333301"]).toMatchObject({ kind: "trimmed", chg: "-80000" });
    expect(k["444444401"]).toMatchObject({ kind: "exited" });
    expect(k["555555501"]).toMatchObject({ kind: "new" });
    expect(k["666666601"]).toMatchObject({ kind: "unchanged", split: "10-for-1" });
    expect(k["777777702"]).toMatchObject({ kind: "unchanged", split: "1-for-20", prevCusip: "777777701", note: "CUSIP changed" });
    expect(k["777777701"]).toBeUndefined();
    expect(k["888888801"]).toMatchObject({ kind: "exited" }); // not paired until both map to one issuer
    expect(k["889999901"]).toMatchObject({ kind: "new" });
    expect(k["A1B2C3101"]).toMatchObject({ kind: "unchanged" });
    expect(k["A1B2C3200"]).toMatchObject({ kind: "added", chg: "2000" });
    expect(changes(db, "2026-06-30")).toEqual([]); // the earliest stored quarter has nothing before it
  });

  it("is idempotent and sends nothing", () => {
    const db = two();
    const before = JSON.stringify(db.prepare("SELECT * FROM f13_change ORDER BY period, cusip").all());
    recomputeF13Changes(db, investorId(db));
    recomputeF13Changes(db, investorId(db), "2026-09-30");
    expect(JSON.stringify(db.prepare("SELECT * FROM f13_change ORDER BY period, cusip").all())).toBe(before);
    expect(db.prepare("SELECT count(*) FROM notification_log").pluck().get()).toBe(0);
  });

  it("never diffs across a gap: Q1 and Q3 stored, no Q2", () => {
    const db = setupInvestorDb();
    put(db, "synthetic_chg_prev", "P-1", "2026-05-10", "03-31-2026");
    put(db, "synthetic_chg_now", "N-1", "2026-11-10");
    expect(db.prepare("SELECT count(*) FROM f13_change").pluck().get()).toBe(0);
    expect(db.prepare("SELECT count(*) FROM f13_position").pluck().get()).toBeGreaterThan(0);
    // The missing quarter arriving later diffs it against both neighbours.
    put(db, "synthetic_chg_prev", "P-2", "2026-08-10");
    expect(changes(db).length).toBeGreaterThan(0);
  });

  it("a filing of the previous quarter that arrives later builds the diff of the quarter after it", () => {
    const db = setupInvestorDb();
    put(db, "synthetic_chg_now", "N-1", "2026-11-10");
    expect(changes(db)).toEqual([]);
    put(db, "synthetic_chg_prev", "P-1", "2026-11-12");
    expect(changes(db).length).toBe(11);
  });

  it("a pin made after the recompute pairs a CUSIP change by issuer CIK (and a second run changes nothing)", () => {
    const db = two();
    expect(setManualCusip(db, "888888801", "THTA", NOW)).toBe(true);
    expect(changes(db).find((r) => r.cusip === "889999901")!.kind).toBe("new"); // only one side is mapped
    expect(setManualCusip(db, "889999901", "THTA", NOW)).toBe(true);
    const rows = changes(db);
    expect(rows.find((r) => r.cusip === "889999901")).toMatchObject({ kind: "added", prevCusip: "888888801", chg: "10000", note: "CUSIP changed" });
    expect(rows.find((r) => r.cusip === "888888801")).toBeUndefined();
    const snap = JSON.stringify(db.prepare("SELECT * FROM f13_change ORDER BY cusip").all());
    recomputeF13Changes(db, investorId(db));
    expect(JSON.stringify(db.prepare("SELECT * FROM f13_change ORDER BY cusip").all())).toBe(snap);
    expect(db.prepare("SELECT count(*) FROM notification_log").pluck().get()).toBe(0);
  });

  it("exclusions follow the list: pinned to an excluded issuer, then removed", () => {
    const db = two();
    expect(changes(db).find((r) => r.cusip === "222222201")).toMatchObject({ excluded: 0, inSummary: 1 });
    setManualCusip(db, "222222201", "SMPLX", NOW); // SMPLX is excluded for sample-activist
    expect(changes(db).find((r) => r.cusip === "222222201")).toMatchObject({ kind: "added", excluded: 1, inSummary: 0 });
    removeExclusion(db, "sample-activist", { cik: SMPLX_CIK });
    expect(changes(db).find((r) => r.cusip === "222222201")).toMatchObject({ excluded: 0, inSummary: 1 });
  });

  it("value in thousands by mistake: flagged on the period, shares-only diff", () => {
    const db = setupInvestorDb();
    put(db, "synthetic_chg_units_prev", "P-1", "2026-08-10");
    put(db, "synthetic_chg_units_now", "N-1", "2026-11-10");
    const flags = JSON.parse(db.prepare("SELECT flags_json FROM f13_period WHERE period = '2026-09-30'").pluck().get() as string);
    expect(flags).toEqual([{ kind: "value_units", filerCik: ACTIVIST_CIK, label: "Sample Activist LP", period: "2026-09-30", prevPeriod: "2026-06-30" }]);
    expect(changes(db).map((r) => [r.cusip, r.kind])).toEqual([["111111101", "unchanged"], ["222222201", "added"], ["333333301", "trimmed"]]);
    expect(db.prepare("SELECT flags_json FROM f13_period WHERE period = '2026-06-30'").pluck().get()).toBeNull();
  });
});
