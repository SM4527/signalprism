import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { migrate } from "@/lib/db";
import { classifySignal, loadReturnCandidates, OUT_OF_RANGE_DAYS, type EligibilityInput } from "@/lib/returns/eligibility";
import { addDays } from "@/lib/signals/dates";

const TODAY = "2026-12-06";
const base: EligibilityInput = { supersededByFiling: null, roundTrip: false, planKind: null, priceTicker: "ACMR", chainFiledAt: "2026-11-24", today: TODAY };

describe("classifySignal", () => {
  it("a normal live signal with a ticker gets pending rows", () => {
    expect(classifySignal(base)).toEqual({ kind: "pending" });
  });
  it("superseded, round trip and plan purchase get no rows", () => {
    expect(classifySignal({ ...base, supersededByFiling: 7 })).toEqual({ kind: "none", why: "superseded" });
    expect(classifySignal({ ...base, roundTrip: true })).toEqual({ kind: "none", why: "round_trip" });
    for (const planKind of ["10b5-1", "espp", "drip", "401k"]) expect(classifySignal({ ...base, planKind })).toEqual({ kind: "none", why: "plan_purchase" });
  });
  it("no price ticker is unavailable", () => {
    expect(classifySignal({ ...base, priceTicker: null })).toEqual({ kind: "unavailable", reason: "no_price_ticker" });
  });
  it("out_of_range starts after 395 days", () => {
    expect(classifySignal({ ...base, chainFiledAt: addDays(TODAY, -OUT_OF_RANGE_DAYS) })).toEqual({ kind: "pending" });
    expect(classifySignal({ ...base, chainFiledAt: addDays(TODAY, -OUT_OF_RANGE_DAYS - 1) })).toEqual({ kind: "unavailable", reason: "out_of_range" });
  });
  it("a chain filed long ago is out of range even though the amendment is recent", () => {
    expect(classifySignal({ ...base, chainFiledAt: "2025-01-10" })).toEqual({ kind: "unavailable", reason: "out_of_range" });
  });
  it("superseded wins over the other reasons", () => {
    expect(classifySignal({ ...base, supersededByFiling: 1, priceTicker: null, chainFiledAt: "2024-01-01" })).toEqual({ kind: "none", why: "superseded" });
  });
});

describe("loadReturnCandidates", () => {
  function setup() {
    const db = new Database(":memory:");
    migrate(db);
    db.pragma("foreign_keys = OFF");
    const filing = db.prepare("INSERT INTO filing (id, accession_no, form_type, issuer_cik, ticker, filed_at, amends_id) VALUES (?, ?, ?, ?, ?, ?, ?)");
    const signal = db.prepare("INSERT INTO signal (id, filing_id, owner_id, issuer_cik, txn_date, shares, value, avg_price, lag_days, superseded_by_filing_id, round_trip, plan_kind) VALUES (?, ?, 1, ?, '2026-11-01', '1', '1', '1', 0, ?, ?, ?)");
    return { db, filing, signal };
  }
  const by = (db: Database.Database) => new Map(loadReturnCandidates(db, TODAY).map((c) => [c.signalId, c]));

  it("a 4/A chain counts from its earliest filing date, and the original is superseded", () => {
    const { db, filing, signal } = setup();
    filing.run(1, "a-1", "4", "100", "ACMR", "2026-11-10", null);
    filing.run(2, "a-2", "4/A", "100", "ACMR", "2026-11-17", 1);
    filing.run(3, "a-3", "4/A", "100", "ACMR", "2026-11-30", 2);
    signal.run(1, 1, "100", 2, 0, null);
    signal.run(2, 2, "100", 3, 0, null);
    signal.run(3, 3, "100", null, 0, null);
    const c = by(db);
    expect(c.get(1)!.eligibility).toEqual({ kind: "none", why: "superseded" });
    expect(c.get(2)!.eligibility).toEqual({ kind: "none", why: "superseded" });
    expect(c.get(3)).toMatchObject({ filedAt: "2026-11-30", chainFiledAt: "2026-11-10", eligibility: { kind: "pending" } });
  });

  it("an amendment of an out-of-range original is out_of_range, not pending", () => {
    const { db, filing, signal } = setup();
    filing.run(1, "b-1", "4", "100", "ACMR", "2025-06-02", null);
    filing.run(2, "b-2", "4/A", "100", "ACMR", "2026-11-30", 1);
    signal.run(2, 2, "100", null, 0, null);
    expect(by(db).get(2)!.eligibility).toEqual({ kind: "unavailable", reason: "out_of_range" });
  });

  it("an unamended signal uses its own filing date; round trip, plan purchase and no ticker are classified", () => {
    const { db, filing, signal } = setup();
    filing.run(1, "c-1", "4", "100", "ACMR", "2026-11-24", null);
    filing.run(2, "c-2", "4", "100", "ACMR", "2026-11-24", null);
    filing.run(3, "c-3", "4", "100", "ACMR", "2026-11-24", null);
    filing.run(4, "c-4", "4", "200", null, "2026-11-24", null);
    signal.run(1, 1, "100", null, 1, null);
    signal.run(2, 2, "100", null, 0, "espp");
    signal.run(3, 3, "100", null, 0, null);
    signal.run(4, 4, "200", null, 0, null);
    const c = by(db);
    expect(c.get(1)!.eligibility).toEqual({ kind: "none", why: "round_trip" });
    expect(c.get(2)!.eligibility).toEqual({ kind: "none", why: "plan_purchase" });
    expect(c.get(3)).toMatchObject({ ticker: "ACMR", chainFiledAt: "2026-11-24", eligibility: { kind: "pending" } });
    expect(c.get(4)).toMatchObject({ ticker: null, eligibility: { kind: "unavailable", reason: "no_price_ticker" } });
  });

  it("terminates on a corrupt amends_id cycle", () => {
    const { db, filing, signal } = setup();
    filing.run(1, "d-1", "4/A", "100", "ACMR", "2026-11-10", 2);
    filing.run(2, "d-2", "4/A", "100", "ACMR", "2026-11-12", 1);
    signal.run(1, 1, "100", null, 0, null);
    expect(by(db).get(1)!.chainFiledAt).toBe("2026-11-10");
  });
});
