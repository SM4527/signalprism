import type Database from "better-sqlite3";
import { beforeEach, describe, expect, it } from "vitest";
import { PriceProviderError } from "@/lib/enrich/price-provider";
import { fillReturns, type FillOptions } from "@/lib/returns/fill";
import { addSignal, dump, makeDb, ScriptedProvider, series } from "./helpers";

// Friday 2026-12-04 11:00 ET: the last expected bar is Thursday 2026-12-03.
const NOW = new Date("2026-12-04T16:00:00Z");
const END = "2026-12-03";
const priced = (d: string) => (d === "2026-08-17" ? "100" : d === "2026-09-16" ? "110" : d === "2026-11-13" ? "90" : "100");
const opts = (o: Partial<FillOptions> = {}): FillOptions => ({ now: NOW, horizons: [30, 90], benchmark: "SPY", budgetMs: 60_000, maxNewTickers: null, ...o });

let db: Database.Database;
let provider: ScriptedProvider;
beforeEach(() => {
  db = makeDb();
  provider = new ScriptedProvider({
    SPY: series("2025-12-01", END),
    ACMR: series("2025-12-01", END, priced),
    BFLD: series("2025-12-01", END),
  });
});

describe("fillReturns", () => {
  it("computes both horizons from one read, with one provider call per ticker per day", async () => {
    addSignal(db, { id: 1, filedAt: "2026-08-14" });
    const r = await fillReturns(db, provider, opts());
    expect(r).toMatchObject({ stopped: "done", tickers: 1, calls: 2, ok: 2, pending: 0 });
    expect(provider.calls.sort()).toEqual(["ACMR", "SPY"]);
    expect(dump(db)).toEqual([
      { signal_id: 1, horizon_days: 30, status: "ok", reason: null, ret_pct: "10.0000", base_date: "2026-08-17", error: null },
      { signal_id: 1, horizon_days: 90, status: "ok", reason: null, ret_pct: "-10.0000", base_date: "2026-08-17", error: null },
    ]);
    const again = await fillReturns(db, provider, opts());
    expect(again.calls).toBe(0);
    expect(provider.calls).toHaveLength(2);
  });

  it("a day with nothing due makes zero provider calls, the benchmark included", async () => {
    addSignal(db, { id: 1, filedAt: "2026-12-01" });
    const r = await fillReturns(db, provider, opts());
    expect(r).toMatchObject({ stopped: "done", tickers: 0, calls: 0, pending: 2 });
    expect(provider.calls).toEqual([]);
  });

  it("makes no request for a ticker whose rows are all ok or unavailable", async () => {
    addSignal(db, { id: 1, filedAt: "2026-08-14" });
    await fillReturns(db, provider, opts());
    provider.calls = [];
    db.prepare("DELETE FROM price_fetch").run(); // a later day: the cache would otherwise answer
    db.prepare("UPDATE signal_return SET status = 'unavailable', reason = 'missing_bar', ret_pct = NULL WHERE horizon_days = 30").run();
    const r = await fillReturns(db, provider, opts());
    expect(r.calls).toBe(0);
    expect(provider.calls).toEqual([]);
    expect(dump(db)[0]).toMatchObject({ status: "unavailable", reason: "missing_bar" });
  });

  it("never rewrites an ok row", async () => {
    addSignal(db, { id: 1, filedAt: "2026-08-14" });
    await fillReturns(db, provider, opts());
    db.prepare("UPDATE signal_return SET ret_pct = '99.0000', computed_at = 'old'").run();
    addSignal(db, { id: 2, filedAt: "2026-08-14", cik: "0009001001" }); // makes the ticker due again
    await fillReturns(db, provider, opts());
    expect(db.prepare("SELECT ret_pct, computed_at FROM signal_return WHERE signal_id = 1 AND horizon_days = 30").get()).toEqual({ ret_pct: "99.0000", computed_at: "old" });
  });

  it("--recompute rewrites ok rows and gives not_found another try", async () => {
    addSignal(db, { id: 1, filedAt: "2026-08-14" });
    await fillReturns(db, provider, opts());
    db.prepare("UPDATE signal_return SET ret_pct = '99.0000' WHERE horizon_days = 30").run();
    db.prepare("UPDATE signal_return SET status = 'unavailable', reason = 'not_found', ret_pct = NULL WHERE horizon_days = 90").run();
    await fillReturns(db, provider, opts({ recompute: true }));
    expect(dump(db).map((d) => [d.status, d.ret_pct])).toEqual([["ok", "10.0000"], ["ok", "-10.0000"]]);
  });

  it("--recompute never fetches a ticker whose only pending rows are not yet due, but does reprocess due and final rows", async () => {
    addSignal(db, { id: 1, filedAt: "2026-08-14" });
    addSignal(db, { id: 2, filedAt: "2026-12-01", ticker: "BFLD", cik: "0009002000" }); // not due
    await fillReturns(db, provider, opts());
    provider.calls = [];
    db.prepare("DELETE FROM price_fetch").run();
    db.prepare("UPDATE signal_return SET status = 'unavailable', reason = 'not_found' WHERE signal_id = 1 AND horizon_days = 90").run();
    const r = await fillReturns(db, provider, opts({ recompute: true }));
    expect(provider.calls).not.toContain("BFLD");
    expect(r.tickers).toBe(1); // ACMR only, from its cache: BFLD (not due) was never looked at
    expect(dump(db).filter((d) => d.signal_id === 1).map((d) => [d.status, d.ret_pct])).toEqual([["ok", "10.0000"], ["ok", "-10.0000"]]);
    expect(dump(db).filter((d) => d.signal_id === 2).every((d) => d.status === "pending")).toBe(true);
  });

  it("heals missing_bar when the ticker is processed anyway and the bar was backfilled", async () => {
    // Nov 12: the 30-day horizon is due, the 90-day one is not. The 09-16 bar is missing: a halt.
    const nov = new Date("2026-11-12T16:00:00Z");
    provider.data.ACMR = series("2025-12-01", "2026-11-11", priced, ["2026-09-16"]);
    provider.data.SPY = series("2025-12-01", "2026-11-11");
    addSignal(db, { id: 1, filedAt: "2026-08-14" });
    await fillReturns(db, provider, opts({ now: nov }));
    expect(dump(db).map((d) => [d.status, d.reason])).toEqual([["unavailable", "missing_bar"], ["pending", null]]);
    // The bar is backfilled into the cache and the 90-day row becomes due on Monday Nov 16.
    db.prepare("INSERT INTO price_bar (ticker, date, close_raw, split_factor, source) VALUES ('ACMR', '2026-09-16', '110', '1', 'fake')").run();
    provider.data.ACMR = series("2025-12-01", "2026-11-13", priced);
    provider.data.SPY = series("2025-12-01", "2026-11-13");
    await fillReturns(db, provider, opts({ now: new Date("2026-11-16T16:00:00Z") }));
    // The 30-day row healed. The 90-day target (Sunday Nov 15) needs Monday's bar, so it is still pending.
    expect(dump(db).map((d) => [d.status, d.reason, d.ret_pct])).toEqual([["ok", null, "10.0000"], ["pending", null, null]]);
  });

  it("writes not_found on a provider 404, once: a rerun does not ask again", async () => {
    addSignal(db, { id: 1, filedAt: "2026-08-14", ticker: "NOPE" });
    const r = await fillReturns(db, provider, opts());
    expect(r.unavailable).toBe(2);
    expect(dump(db).map((d) => [d.status, d.reason, d.error])).toEqual([["unavailable", "not_found", null], ["unavailable", "not_found", null]]);
    provider.calls = [];
    expect((await fillReturns(db, provider, opts())).calls).toBe(0);
    expect(provider.calls).toEqual([]);
  });

  it("a guard stops the run cleanly: the first ticker is done, the rest stay pending", async () => {
    addSignal(db, { id: 1, filedAt: "2026-08-14" });
    addSignal(db, { id: 2, filedAt: "2026-08-14", ticker: "BFLD", cik: "0009002000" });
    addSignal(db, { id: 3, filedAt: "2026-08-14", ticker: "BFLD", cik: "0009002001" });
    provider.fail.set("ACMR", new PriceProviderError("rate_limited", "hourly request limit reached"));
    const r = await fillReturns(db, provider, opts());
    expect(r.stopped).toBe("guard");
    // BFLD has the most signals, so it ran first; ACMR hit the guard.
    const rows = dump(db);
    expect(rows.filter((d) => d.signal_id > 1).every((d) => d.status === "ok")).toBe(true);
    expect(rows.filter((d) => d.signal_id === 1).map((d) => [d.status, d.error])).toEqual([["pending", "rate_limited"], ["pending", "rate_limited"]]);
  });

  it("another provider error is stored as a class and the run goes on", async () => {
    addSignal(db, { id: 1, filedAt: "2026-08-14" });
    addSignal(db, { id: 2, filedAt: "2026-08-14", ticker: "BFLD", cik: "0009002000" });
    addSignal(db, { id: 3, filedAt: "2026-08-14", ticker: "BFLD", cik: "0009002001" });
    provider.fail.set("BFLD", new PriceProviderError("unavailable", "Tiingo answered 503"));
    const r = await fillReturns(db, provider, opts());
    expect(r.stopped).toBe("done");
    const rows = dump(db);
    expect(rows.filter((d) => d.signal_id === 2).map((d) => [d.status, d.error, d.ret_pct])).toEqual([["pending", "unavailable", null], ["pending", "unavailable", null]]);
    expect(rows.filter((d) => d.signal_id === 1).every((d) => d.status === "ok")).toBe(true);
  });

  it("computes nothing when the benchmark fails, and stops with spy", async () => {
    addSignal(db, { id: 1, filedAt: "2026-08-14" });
    provider.fail.set("SPY", new PriceProviderError("unavailable", "x"));
    const r = await fillReturns(db, provider, opts());
    expect(r).toMatchObject({ stopped: "spy", pending: 2, ok: 0 });
    expect(provider.calls).toEqual(["SPY"]);
  });

  it("stops on the time budget, before the first ticker", async () => {
    addSignal(db, { id: 1, filedAt: "2026-08-14" });
    const r = await fillReturns(db, provider, opts({ budgetMs: 0 }));
    expect(r).toMatchObject({ stopped: "budget", tickers: 0, resumeAfter: "ACMR", pending: 2 });
  });

  it("stops with reserve when the new-ticker budget is used up, and says where to resume", async () => {
    addSignal(db, { id: 1, filedAt: "2026-08-14" });
    addSignal(db, { id: 2, filedAt: "2026-08-14", ticker: "BFLD", cik: "0009002000" });
    addSignal(db, { id: 3, filedAt: "2026-08-14", ticker: "BFLD", cik: "0009002001" });
    const r = await fillReturns(db, provider, opts({ maxNewTickers: 2 })); // the benchmark takes one
    expect(r).toMatchObject({ stopped: "reserve", tickers: 1, resumeAfter: "ACMR" });
    expect(provider.calls.sort()).toEqual(["BFLD", "SPY"]);
  });

  it("--limit and --ticker narrow the run", async () => {
    addSignal(db, { id: 1, filedAt: "2026-08-14" });
    addSignal(db, { id: 2, filedAt: "2026-08-14", ticker: "BFLD", cik: "0009002000" });
    expect((await fillReturns(db, provider, opts({ onlyTicker: "bfld" }))).tickers).toBe(1);
    expect(provider.calls.sort()).toEqual(["BFLD", "SPY"]);
    expect((await fillReturns(db, provider, opts({ limit: 1 }))).tickers).toBe(1);
  });
});

describe("rows follow eligibility", () => {
  it("a pending row whose filing turns 396 days old becomes out_of_range, and its ticker is not fetched", async () => {
    addSignal(db, { id: 1, filedAt: "2025-11-04" }); // 395 days before 2026-12-04 is 2025-11-04
    await fillReturns(db, provider, opts({ now: new Date("2026-12-03T16:00:00Z") }));
    db.prepare("UPDATE signal_return SET status = 'pending', reason = NULL, ret_pct = NULL").run();
    provider.calls = [];
    db.prepare("DELETE FROM price_fetch").run();
    const r = await fillReturns(db, provider, opts({ now: new Date("2026-12-05T16:00:00Z") })); // now 396+ days
    expect(dump(db).map((d) => [d.status, d.reason])).toEqual([["unavailable", "out_of_range"], ["unavailable", "out_of_range"]]);
    expect(r.calls).toBe(0);
    expect(provider.calls).toEqual([]);
  });

  it("creates no_price_ticker rows and no rows for superseded, round-trip and plan purchases", async () => {
    addSignal(db, { id: 1, filedAt: "2026-08-14", ticker: null });
    addSignal(db, { id: 2, filedAt: "2026-08-14", supersededByFiling: 9, cik: "0009002000" });
    addSignal(db, { id: 3, filedAt: "2026-08-14", roundTrip: 1, cik: "0009002001" });
    addSignal(db, { id: 4, filedAt: "2026-08-14", planKind: "espp", cik: "0009002002" });
    await fillReturns(db, provider, opts());
    expect(dump(db).map((d) => [d.signal_id, d.status, d.reason])).toEqual([[1, "unavailable", "no_price_ticker"], [1, "unavailable", "no_price_ticker"]]);
    expect(provider.calls).toEqual([]);
  });

  it("deletes the rows of a signal that became superseded, round trip or plan purchase", async () => {
    addSignal(db, { id: 1, filedAt: "2026-08-14" });
    await fillReturns(db, provider, opts());
    expect(dump(db)).toHaveLength(2);
    db.prepare("UPDATE signal SET round_trip = 1").run();
    await fillReturns(db, provider, opts());
    expect(dump(db)).toHaveLength(0);
  });

  it("a 4/A swap after ok rows: the new current signal gets the same base date and returns, the old rows are gone", async () => {
    addSignal(db, { id: 1, filedAt: "2026-08-14" });
    await fillReturns(db, provider, opts());
    const before = dump(db).map(({ horizon_days, status, ret_pct, base_date }) => ({ horizon_days, status, ret_pct, base_date }));
    // The 4/A, filed a week later, amends filing 1 and replaces its signal.
    addSignal(db, { id: 2, filingId: 2, filedAt: "2026-08-21", amendsId: 1, formType: "4/A", cik: "0009001001" });
    db.prepare("UPDATE signal SET superseded_by_filing_id = 2 WHERE id = 1").run();
    db.prepare("UPDATE signal SET issuer_cik = (SELECT issuer_cik FROM signal WHERE id = 1) WHERE id = 2").run();
    db.prepare("UPDATE filing SET issuer_cik = (SELECT issuer_cik FROM filing WHERE id = 1) WHERE id = 2").run();
    provider.calls = [];
    const r = await fillReturns(db, provider, opts());
    const after = dump(db);
    expect(after.every((d) => d.signal_id === 2)).toBe(true);
    expect(after.map(({ horizon_days, status, ret_pct, base_date }) => ({ horizon_days, status, ret_pct, base_date }))).toEqual(before);
    expect(after[0].base_date).toBe("2026-08-17"); // the chain's earliest filing, not the 4/A's
    expect(r.calls).toBe(0); // from the cache: no provider call
  });
});

describe("staleness contract", () => {
  it("computes nothing for a ticker whose fetch failed, even with old bars cached", async () => {
    addSignal(db, { id: 1, filedAt: "2026-08-14" });
    await fillReturns(db, provider, opts({ now: new Date("2026-09-30T16:00:00Z") })); // caches bars to 09-29; 90d pending
    provider.data.ACMR = series("2025-12-01", END, priced);
    provider.fail.set("ACMR", new PriceProviderError("unavailable", "x"));
    db.prepare("DELETE FROM price_fetch").run();
    await fillReturns(db, provider, opts());
    expect(dump(db)[1]).toMatchObject({ status: "pending", error: "unavailable", ret_pct: null });
  });
});
