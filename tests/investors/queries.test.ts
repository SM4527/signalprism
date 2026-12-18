import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ingestF13Filing } from "@/lib/investors/f13-ingest";
import { ingestStakeFiling } from "@/lib/investors/stake-ingest";
import { filerPolls, getInvestor, investorStatus, investorsForIssuer, listInvestors, listUnconfirmedMatches, listUnresolvedCusips, newFilingCounts } from "@/lib/queries/investors";
import { setManualCusip } from "@/lib/investors/cusip";
import { storeTickerMap } from "@/lib/sec/ticker-map";
import { ACTIVIST_CIK, NOW, f13Xml, ingestInvestor, investorId, setupInvestorDb, type Db } from "./helpers";

const BRIGHT = "0009700031"; // synthetic_13d_new: 9.8%
const CEDAR = "0009700032"; // 8.0%, then 4.1%

const stake = (db: Db, acc: string, form: string, file: string, filedAt: string, historical = true) =>
  ingestStakeFiling(
    db,
    { accession: acc, filerCik: ACTIVIST_CIK, investorId: investorId(db), formType: form, filedAt, xml: readFileSync(join(process.cwd(), "tests", "fixtures", "sched13", file), "utf8"), historical },
    NOW,
  );
const f13 = (db: Db, acc: string, dir: string, filedAt = "2026-11-14") =>
  ingestF13Filing(db, { accession: acc, filerCik: ACTIVIST_CIK, investorId: investorId(db), filedAt, primaryXml: f13Xml(dir, "primary_doc.xml"), infoTableXml: f13Xml(dir, "infotable.xml") }, NOW);

describe("listInvestors", () => {
  it("counts an issuer as an open stake only while its last structured filing is at least 5%", () => {
    const db = setupInvestorDb();
    expect(listInvestors(db)[0]).toMatchObject({ slug: "sample-activist", openStakes: 0, latest13f: null, lastActivity: null, enabled: true });
    stake(db, "S-1", "SCHEDULE 13D", "synthetic_13d_new.xml", "2026-10-01");
    stake(db, "S-2", "SCHEDULE 13D", "synthetic_13d_cedar_orig.xml", "2026-10-02");
    expect(listInvestors(db)[0].openStakes).toBe(2);
    stake(db, "S-3", "SCHEDULE 13D/A", "synthetic_13d_a_below5.xml", "2026-11-02"); // Cedar Ridge falls to 4.1%
    const row = listInvestors(db)[0];
    expect(row.openStakes).toBe(1);
    expect(row.lastActivity).toBe("2026-11-02");
  });

  it("reports the filers with labels, the latest 13F, and the newest activity across stakes, Form 4s and 13Fs", () => {
    const db = setupInvestorDb();
    f13(db, "F-1", "synthetic_hr_mixed", "2026-11-14");
    ingestInvestor(db, "synthetic_investor_buy_large.xml", "I-1", "2026-11-19");
    const row = listInvestors(db)[0];
    expect(row.filers).toEqual([{ cik: ACTIVIST_CIK, label: "Sample Activist LP" }]);
    expect(row.latest13f).toMatchObject({ filedAt: "2026-11-14" });
    expect(row.latest13f!.period).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(row.lastActivity!.slice(0, 10)).toBe("2026-11-19");
  });
});

describe("getInvestor", () => {
  it("returns stakes newest first with previous %, legacy rows as link-only, and the excluded flag", () => {
    const db = setupInvestorDb();
    stake(db, "S-1", "SCHEDULE 13D", "synthetic_13d_cedar_orig.xml", "2026-10-02");
    stake(db, "S-2", "SCHEDULE 13D/A", "synthetic_13d_a_below5.xml", "2026-11-02");
    stake(db, "S-X", "SCHEDULE 13D", "synthetic_13d_excluded.xml", "2026-11-03");
    ingestStakeFiling(db, { accession: "S-L", filerCik: ACTIVIST_CIK, investorId: investorId(db), formType: "SC 13D", filedAt: "2026-09-01", xml: null, historical: true }, NOW);
    const d = getInvestor(db, "sample-activist")!;
    expect(d.stakes.map((s) => s.accession)).toEqual(["S-X", "S-2", "S-1", "S-L"]);
    expect(d.stakes.find((s) => s.accession === "S-2")).toMatchObject({ stakePct: "4.1", prevStakePct: "8", excluded: false, isLegacy: false });
    expect(d.stakes.find((s) => s.accession === "S-X")!.excluded).toBe(true);
    expect(d.stakes.find((s) => s.accession === "S-L")).toMatchObject({ isLegacy: true, stakePct: null });
  });

  it("lists buys and sells of the investor's filers, with value as shares x price and the excluded flag", () => {
    const db = setupInvestorDb();
    ingestInvestor(db, "synthetic_investor_buy_large.xml", "I-1", "2026-11-19");
    ingestInvestor(db, "synthetic_investor_excluded.xml", "I-2", "2026-11-19");
    const d = getInvestor(db, "sample-activist")!;
    expect(d.trades.length).toBeGreaterThan(1);
    for (const t of d.trades) {
      expect(["P", "S"]).toContain(t.code);
      expect(t.valueUsd).toMatch(/^\d+\.\d{2}$/);
    }
    expect(d.trades.filter((t) => t.excluded).every((t) => t.issuer.ticker === "SMPLX")).toBe(true);
    expect(d.trades.some((t) => t.excluded)).toBe(true);
  });

  it("13F: holdings sorted by value, percent of the reported portfolio, and an unapplied NEW HOLDINGS noted", () => {
    const db = setupInvestorDb();
    f13(db, "F-1", "synthetic_hr_mixed");
    const d = getInvestor(db, "sample-activist")!;
    const h = d.f13!.holdings;
    expect(h.length).toBeGreaterThan(1);
    expect(h.map((x) => Number(x.valueUsd))).toEqual([...h.map((x) => Number(x.valueUsd))].sort((a, b) => b - a));
    const total = Number(d.f13!.totalValueUsd);
    for (const x of h) expect(Number(x.pctOfPortfolio)).toBeCloseTo((Number(x.valueUsd) / total) * 100, 3);
    expect(d.f13!.unappliedNewHoldings).toBeNull();
    // A NEW HOLDINGS whose table was not found stays unapplied (B4 applies the ones with a table).
    ingestF13Filing(db, { accession: "F-N", filerCik: ACTIVIST_CIK, investorId: investorId(db), filedAt: "2026-11-20", primaryXml: f13Xml("synthetic_hra_new_holdings", "primary_doc.xml"), infoTableXml: null }, NOW);
    expect(getInvestor(db, "sample-activist")!.f13!.unappliedNewHoldings).toMatchObject({ accession: "F-N" });
  });

  it("carries excluded and unresolved exclusions; unknown slug is null; onWatchlist is a boolean", () => {
    const db = setupInvestorDb();
    db.prepare("INSERT INTO investor_exclusion_unresolved (investor_id, source_value, created_at) VALUES (?, 'ZZZ', 't')").run(investorId(db));
    const d = getInvestor(db, "sample-activist")!;
    expect(d.excludedIssuers.map((e) => e.sourceValue)).toEqual(["SMPLX"]);
    expect(d.unresolvedExclusions).toEqual(["ZZZ"]);
    expect(d.excludedIssuers[0].issuer).toMatchObject({ ticker: "SMPLX", onWatchlist: false });
    expect(getInvestor(db, "nope")).toBeNull();
  });
});

describe("investorsForIssuer (the Big investors card)", () => {
  it("shows an open stake, a 13F holding and trades, marks excluded pairs, and skips disabled investors", () => {
    const db = setupInvestorDb();
    stake(db, "S-1", "SCHEDULE 13D", "synthetic_13d_new.xml", "2026-10-01");
    stake(db, "S-X", "SCHEDULE 13D", "synthetic_13d_excluded.xml", "2026-11-03");
    const [bright] = investorsForIssuer(db, BRIGHT);
    expect(bright).toMatchObject({ slug: "sample-activist", excluded: false, stake: { stakePct: "9.8", prevStakePct: null }, f13: null, trades: [] });
    expect(investorsForIssuer(db, "0009700009")[0]).toMatchObject({ excluded: true, stake: { stakePct: "7.2" } });
    expect(investorsForIssuer(db, "0000000001")).toEqual([]);
    db.prepare("UPDATE investor SET enabled = 0").run();
    expect(investorsForIssuer(db, BRIGHT)).toEqual([]);
  });

  it("a stake that fell below 5% is not shown as open", () => {
    const db = setupInvestorDb();
    stake(db, "S-1", "SCHEDULE 13D", "synthetic_13d_cedar_orig.xml", "2026-10-02");
    stake(db, "S-2", "SCHEDULE 13D/A", "synthetic_13d_a_below5.xml", "2026-11-02");
    expect(investorsForIssuer(db, CEDAR)).toEqual([]);
  });
});

describe("CUSIP review lists and status counts", () => {
  it("lists unresolved CUSIPs of the latest 13F with the holder, drops one once pinned, and lists unconfirmed name matches", () => {
    const db = setupInvestorDb();
    f13(db, "F-1", "synthetic_hr_mixed");
    const before = listUnresolvedCusips(db);
    expect(before.length).toBeGreaterThan(0);
    expect(before[0]).toMatchObject({ holder: "Sample Activist LP (synthetic)", holderSlug: "sample-activist" });
    storeTickerMap(db, JSON.stringify({ "0": { cik_str: 9000001, ticker: "ACMR", title: "Acme Robotics Corp" } }), NOW);
    expect(setManualCusip(db, before[0].cusip, "ACMR", NOW)).toBe(true);
    expect(listUnresolvedCusips(db).map((u) => u.cusip6)).not.toContain(before[0].cusip6);
    db.prepare("INSERT OR REPLACE INTO cusip_map (cusip6, issuer_cik, ticker, source, confirmed, updated_at) VALUES ('111111', '0009000001', 'ACMR', 'name', 0, 't')").run();
    expect(listUnconfirmedMatches(db).map((m) => m.cusip6)).toContain("111111");
  });

  it("status counts followed investors, unresolved exclusions and filer parse errors; the poll table shows each filer", () => {
    const db = setupInvestorDb();
    db.prepare("INSERT INTO investor_exclusion_unresolved (investor_id, source_value, created_at) VALUES (?, 'ZZZ', 't')").run(investorId(db));
    db.prepare("INSERT INTO filer_parse_error (accession_no, filer_cik, investor_id, filed_at, error) VALUES ('E-1', ?, ?, '2026-11-01', 'parse')").run(ACTIVIST_CIK, investorId(db));
    db.prepare("INSERT INTO filer_cursor (filer_cik, last_polled_at, backfill_done) VALUES (?, '2026-11-26T15:00:00Z', 1)").run(ACTIVIST_CIK);
    expect(investorStatus(db)).toEqual({ followed: 1, lastPollAt: "2026-11-26T15:00:00Z", unresolvedCusips: 0, unresolvedExclusions: 1, parseErrors: 1 });
    expect(filerPolls(db)).toEqual([{ filerCik: ACTIVIST_CIK, label: "Sample Activist LP", investor: "Sample Activist LP (synthetic)", lastPolledAt: "2026-11-26T15:00:00Z", lastError: null, backfillDone: true }]);
    db.prepare("UPDATE investor SET enabled = 0").run();
    expect(investorStatus(db).followed).toBe(0);
  });

  it("counts new 13D/13G and 13F filings since a time", () => {
    const db = setupInvestorDb();
    stake(db, "S-1", "SCHEDULE 13D", "synthetic_13d_new.xml", "2026-10-01");
    f13(db, "F-1", "synthetic_hr_mixed");
    expect(newFilingCounts(db, "2000-01-01T00:00:00Z")).toEqual({ stakes: 1, f13: 1 });
    expect(newFilingCounts(db, "2999-01-01T00:00:00Z")).toEqual({ stakes: 0, f13: 0 });
  });
});
