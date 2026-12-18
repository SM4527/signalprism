import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { applyNewHoldings, ingestF13Filing } from "@/lib/investors/f13-ingest";
import { refreshAllF13 } from "@/lib/investors/f13-changes";
import { retireFiler, ignoreForPeriod, resolveAddedFiler } from "@/lib/investors/f13-resolve";
import { runF13DailyStatuses } from "@/lib/scheduler";
import { getInvestor, listInvestors } from "@/lib/queries/investors";
import { f13StatusesDue } from "@/lib/investors/f13-status";
import { parseF13InfoTable, parseF13Primary } from "@/lib/sec/f13-parser";
import { ACTIVIST_CIK, f13Xml, investorId, setupInvestorDb, type Db } from "./helpers";

const B = "0009999002";
const T = (iso: string) => new Date(`${iso}T15:00:00Z`);
const real = (acc: string) => readFileSync(join(process.cwd(), "tests", "fixtures", "f13", acc, "primary_doc.xml"), "utf8");
const realTable = (acc: string) => readFileSync(join(process.cwd(), "tests", "fixtures", "f13", acc, "infotable.xml"), "utf8");

function setup() {
  const db = setupInvestorDb();
  db.prepare("INSERT INTO investor_filer (investor_id, filer_cik, label) VALUES (?, ?, 'Second filer')").run(investorId(db), B);
  return db;
}
interface Put { filer?: string; period?: string; info?: string | null; infoDir?: string; now?: string; via?: "poll" | "backfill" }
/** Ingest a synthetic 13F: `dir` gives the primary doc (and table unless `infoDir`/`info` say otherwise), `period` is MM-DD-YYYY. */
function put(db: Db, dir: string, accession: string, filedAt: string, o: Put = {}) {
  const sub = (x: string) => (o.period ? x.replace(/\d{2}-\d{2}-\d{4}/g, o.period) : x);
  const info = o.info !== undefined ? o.info : sub(f13Xml(o.infoDir ?? dir, "infotable.xml"));
  return ingestF13Filing(
    db,
    { accession, filerCik: o.filer ?? ACTIVIST_CIK, investorId: investorId(db), filedAt, primaryXml: sub(f13Xml(dir, "primary_doc.xml")), infoTableXml: info, via: o.via },
    T(o.now ?? filedAt),
  );
}
const noticeOnly = (db: Db, dir: string, accession: string, filedAt: string, o: Put = {}) => put(db, dir, accession, filedAt, { ...o, info: null });
const positions = (db: Db, period: string) =>
  (db.prepare("SELECT cusip, shares FROM f13_position WHERE investor_id = ? AND period = ? ORDER BY cusip").all(investorId(db), period) as { cusip: string; shares: string }[]).map((r) => `${r.cusip}:${r.shares}`);
const period = (db: Db, p: string) =>
  db.prepare("SELECT status, diff_final AS final, completed_via AS via, completed_at AS at FROM f13_period WHERE investor_id = ? AND period = ?").get(investorId(db), p) as { status: string; final: number; via: string | null; at: string | null };
const kinds = (db: Db, p: string) => db.prepare("SELECT cusip, kind FROM f13_change WHERE investor_id = ? AND period = ? ORDER BY cusip").all(investorId(db), p) as { cusip: string; kind: string }[];
const latest = (db: Db) => db.prepare("SELECT accession_no FROM f13_filing WHERE is_latest = 1 ORDER BY accession_no").pluck().all();
const issues = (db: Db) => db.prepare("SELECT period, filer_cik AS filer, kind, resolution, resolved_at IS NOT NULL AS closed FROM f13_filer_issue ORDER BY id").all();
const sends = (db: Db) => db.prepare("SELECT count(*) FROM notification_log").pluck().get();

describe("parser: 13F-NT, combination report, other managers", () => {
  it("the real Invik 13F-NT: NOTICE, the file number, one other manager with a CIK", () => {
    const r = parseF13Primary(real("0001415889-25-021636"));
    expect(r).toMatchObject({
      ok: true,
      primary: {
        submissionType: "13F-NT", reportType: "NOTICE", period: "2025-06-30", filerFileNumber: "028-22172", amendmentType: null, includedManagers: [],
        coverManagers: [{ name: "Kinnevik AB (publ)", cik: "0001766574", fileNumber: "028-22117" }],
      },
    });
  });
  it("a combination report lists the included managers (summary page) apart from the cover's other managers", () => {
    const r = parseF13Primary(f13Xml("synthetic_hr_combination", "primary_doc.xml"));
    expect(r).toMatchObject({
      ok: true,
      primary: {
        reportType: "COMBINATION", submissionType: "13F-HR",
        includedManagers: [{ cik: "0009999002", fileNumber: "028-99002" }],
        coverManagers: [{ cik: "0009999888", fileNumber: "028-88888" }],
      },
    });
  });
  it("a manager without a CIK keeps its file number; a notice that states a holdings type (or the reverse) is a parse error", () => {
    expect(parseF13Primary(f13Xml("synthetic_nt_filenumber", "primary_doc.xml"))).toMatchObject({ ok: true, primary: { coverManagers: [{ cik: null, fileNumber: "028-99002" }] } });
    expect(parseF13Primary(f13Xml("synthetic_nt_followed", "primary_doc.xml").replace("13F NOTICE", "13F HOLDINGS REPORT"))).toEqual({ ok: false, error: "report_type" });
    expect(parseF13Primary(f13Xml("synthetic_hr_mixed", "primary_doc.xml").replace("13F HOLDINGS REPORT", "13F NOTICE"))).toEqual({ ok: false, error: "report_type" });
    expect(parseF13Primary(f13Xml("synthetic_nt_followed", "primary_doc.xml").replace("0009999002", "99x"))).toEqual({ ok: false, error: "manager" });
  });
  it("the real Davidson Kempner NEW HOLDINGS table: two holdings, option rows stored but not holdings", () => {
    const t = parseF13InfoTable(realTable("0001595082-26-000027"));
    if (!t.ok) throw new Error(t.error);
    expect(t.table.holdings.map((h) => h.shares).sort()).toEqual(["4315380", "888190"]);
    expect(t.table.rows).toHaveLength(4);
  });
});

describe("amendments: NEW HOLDINGS merge, RESTATEMENT order", () => {
  it("a NEW HOLDINGS of Q2 adds its rows, turns Q3's 'new' into 'unchanged', and recomputes both periods", () => {
    const db = setup();
    put(db, "synthetic_hr_older_period", "Q2", "2026-08-10", { period: "06-30-2026" }); // BFLD 70k, ACME 50k
    // Q3 holds DUNMORE 31,000 only: the original table is the NEW HOLDINGS fixture's.
    put(db, "synthetic_hr_mixed", "Q3", "2026-11-10", { infoDir: "synthetic_hra_new_holdings" });
    expect(kinds(db, "2026-09-30")).toEqual([
      { cusip: "004680105", kind: "exited" }, { cusip: "096710107", kind: "exited" }, { cusip: "265000106", kind: "new" },
    ]);
    put(db, "synthetic_hra_new_holdings", "Q2N", "2026-11-12", { period: "06-30-2026" });
    expect(positions(db, "2026-06-30")).toEqual(["004680105:50000", "096710107:70000", "265000106:31000"]);
    expect(kinds(db, "2026-09-30")).toEqual([
      { cusip: "004680105", kind: "exited" }, { cusip: "096710107", kind: "exited" }, { cusip: "265000106", kind: "unchanged" },
    ]);
    expect(latest(db)).toEqual(["Q3"]); // Q3 is the current period; Q2 and its amendment are not
    expect(db.prepare("SELECT applied FROM f13_filing WHERE accession_no = 'Q2N'").pluck().get()).toBe(1);
    expect(sends(db)).toBe(0);
  });

  it("order: a RESTATEMENT filed after a NEW HOLDINGS drops it; a NEW HOLDINGS filed after the RESTATEMENT is added", () => {
    const a = setup();
    put(a, "synthetic_hr_mixed", "O", "2026-11-10");
    put(a, "synthetic_hra_new_holdings", "N", "2026-11-12");
    expect(positions(a, "2026-09-30")).toContain("265000106:31000");
    put(a, "synthetic_hra_restatement", "R", "2026-11-14");
    expect(positions(a, "2026-09-30")).not.toContain("265000106:31000");
    expect(positions(a, "2026-09-30")).toContain("096710107:150000");
    expect(a.prepare("SELECT accession_no AS a, superseded_by IS NOT NULL AS s FROM f13_filing ORDER BY accession_no").all()).toEqual([
      { a: "N", s: 1 }, { a: "O", s: 1 }, { a: "R", s: 0 },
    ]);
    expect(latest(a)).toEqual(["R"]);

    const b = setup();
    put(b, "synthetic_hr_mixed", "O", "2026-11-10");
    put(b, "synthetic_hra_restatement", "R", "2026-11-12");
    put(b, "synthetic_hra_new_holdings", "N", "2026-11-14");
    expect(positions(b, "2026-09-30")).toContain("265000106:31000");
    expect(positions(b, "2026-09-30")).toContain("096710107:150000");
    expect(b.prepare("SELECT accession_no AS a, superseded_by IS NOT NULL AS s FROM f13_filing ORDER BY accession_no").all()).toEqual([
      { a: "N", s: 0 }, { a: "O", s: 1 }, { a: "R", s: 0 },
    ]);
    expect(latest(b)).toEqual(["N", "R"]);
  });

  it("the holdings' filed date is the base report's (original, then the RESTATEMENT), never a NEW HOLDINGS amendment's", () => {
    const db = setup();
    const dates = () => [getInvestor(db, "sample-activist")!.f13!.filedAt, listInvestors(db)[0].latest13f!.filedAt];
    put(db, "synthetic_hr_mixed", "O", "2026-11-10");
    expect(dates()).toEqual(["2026-11-10", "2026-11-10"]);
    put(db, "synthetic_hra_new_holdings", "N", "2026-11-12");
    expect(dates()).toEqual(["2026-11-10", "2026-11-10"]);
    put(db, "synthetic_hra_restatement", "R", "2026-11-14");
    expect(dates()).toEqual(["2026-11-14", "2026-11-14"]);
    put(db, "synthetic_hra_new_holdings", "N2", "2026-11-18");
    expect(dates()).toEqual(["2026-11-14", "2026-11-14"]);
  });

  it("a NEW HOLDINGS without a stored base report adds nothing and does not make the filer 'filed'", () => {
    const db = setup();
    put(db, "synthetic_hra_new_holdings", "N", "2026-11-14");
    expect(positions(db, "2026-09-30")).toEqual([]);
    expect(latest(db)).toEqual([]);
  });

  it("a NEW HOLDINGS whose table was not found stays unapplied until applyNewHoldings reads it", () => {
    const db = setup();
    put(db, "synthetic_hr_mixed", "O", "2026-11-10");
    put(db, "synthetic_hra_new_holdings", "N", "2026-11-14", { info: null });
    expect(db.prepare("SELECT applied FROM f13_filing WHERE accession_no = 'N'").pluck().get()).toBe(0);
    expect(positions(db, "2026-09-30")).not.toContain("265000106:31000");
    const id = db.prepare("SELECT id FROM f13_filing WHERE accession_no = 'N'").pluck().get() as number;
    expect(applyNewHoldings(db, id, f13Xml("synthetic_hra_new_holdings", "infotable.xml"), T("2026-11-20"), "backfill")).toEqual({ status: "applied" });
    expect(positions(db, "2026-09-30")).toContain("265000106:31000");
    expect(applyNewHoldings(db, id, "<x/>", T("2026-11-20"), "backfill")).toEqual({ status: "not_pending" });
  });
});

describe("13F-NT and combination reports", () => {
  it("a notice counts as filed: the period completes, with no holdings from that filer", () => {
    const db = setup();
    put(db, "synthetic_hr_older_period", "A2", "2026-08-10", { period: "06-30-2026" });
    put(db, "synthetic_hr_untracked", "B2", "2026-08-11", { period: "06-30-2026", filer: B });
    put(db, "synthetic_hr_older_period", "A3", "2026-11-10", { period: "09-30-2026" });
    expect(period(db, "2026-09-30").status).toBe("waiting"); // B has not filed yet (2026-11-10)
    noticeOnly(db, "synthetic_nt_followed", "B3", "2026-11-12", { filer: B });
    // the notice names B itself as "other manager" in this fixture: fine, a notice always counts for its own filer
    expect(period(db, "2026-09-30").status).toBe("complete");
    expect(db.prepare("SELECT report_type AS t, applied FROM f13_filing WHERE accession_no = 'B3'").get()).toEqual({ t: "NOTICE", applied: 0 });
    expect(issues(db)).toEqual([]); // the named manager (0009999002) is followed
  });

  it("a notice naming an unfollowed manager opens reported_by_unfollowed; adding that manager as a filer closes it", () => {
    const db = setup();
    put(db, "synthetic_hr_older_period", "A2", "2026-08-10", { period: "06-30-2026" });
    noticeOnly(db, "synthetic_nt_unfollowed", "A3", "2026-11-10", { filer: ACTIVIST_CIK });
    expect(issues(db)).toEqual([{ period: "2026-09-30", filer: ACTIVIST_CIK, kind: "reported_by_unfollowed", resolution: null, closed: 0 }]);
    expect(JSON.parse(db.prepare("SELECT detail_json FROM f13_filer_issue").pluck().get() as string).managers).toEqual([{ name: "Wholly Made Up Partners LP (synthetic)", cik: "0009999777", fileNumber: "028-77777" }]);
    db.prepare("INSERT INTO investor_filer (investor_id, filer_cik, label) VALUES (?, '0009999777', 'Made up')").run(investorId(db));
    resolveAddedFiler(db, "sample-activist", T("2026-11-12"));
    expect(issues(db)).toEqual([{ period: "2026-09-30", filer: ACTIVIST_CIK, kind: "reported_by_unfollowed", resolution: "added_filer", closed: 1 }]);
    expect(sends(db)).toBe(0);
  });

  it("a manager named by file number only is matched against the file number a followed filer states", () => {
    const db = setup();
    put(db, "synthetic_hr_older_period", "B2", "2026-08-10", { period: "06-30-2026", filer: B });
    db.prepare("UPDATE f13_filing SET form13f_file_number = '028-99002' WHERE accession_no = 'B2'").run();
    noticeOnly(db, "synthetic_nt_filenumber", "A3", "2026-11-10");
    expect(issues(db)).toEqual([]);
    db.prepare("UPDATE f13_filing SET form13f_file_number = '028-11111' WHERE accession_no = 'B2'").run();
    refreshAllF13(db, { via: "resolution", now: T("2026-11-11") });
    expect(issues(db)).toHaveLength(1);
  });

  it("a notice-only period is complete for flags and never current", () => {
    const db = setup();
    put(db, "synthetic_hr_mixed", "A2", "2026-08-10", { period: "06-30-2026" });
    noticeOnly(db, "synthetic_nt_followed", "A3", "2026-11-10");
    expect(period(db, "2026-09-30").status).toBe("complete");
    expect(latest(db)).toEqual(["A2"]);
    expect(positions(db, "2026-09-30")).toEqual([]);
    expect(db.prepare("SELECT status FROM f13_period WHERE investor_id = ? AND period = '2026-09-30'").pluck().get(investorId(db))).toBe("complete");
  });

  it("a combination report that includes the other filer is used alone (no double counting) and counts that filer as filed", () => {
    const db = setup();
    put(db, "synthetic_hr_older_period", "A2", "2026-08-10", { period: "06-30-2026" });
    put(db, "synthetic_hr_older_period", "B2", "2026-08-11", { period: "06-30-2026", filer: B });
    put(db, "synthetic_hr_combination", "A3", "2026-11-10");
    expect(period(db, "2026-09-30").status).toBe("complete"); // B is covered by A's combination report
    put(db, "synthetic_hr_older_period", "B3", "2026-11-11", { period: "09-30-2026", filer: B });
    expect(positions(db, "2026-09-30")).toContain("096710107:125000"); // A's own table, B's 70,000 not added
    expect(db.prepare("SELECT sources_json FROM f13_position WHERE period = '2026-09-30' AND cusip = '096710107'").pluck().get()).toBe('{"accessions":["A3"],"combined":true}');
  });
});

describe("statuses, the clock and the diff gate", () => {
  /** Q2: A (BFLD, ACME) and B (FERN) both filed; Q3: only A filed. */
  function missingB() {
    const db = setup();
    put(db, "synthetic_hr_older_period", "A2", "2026-08-10", { period: "06-30-2026" });
    put(db, "synthetic_hr_untracked", "B2", "2026-08-11", { period: "06-30-2026", filer: B });
    put(db, "synthetic_hr_older_period", "A3", "2026-11-10", { period: "09-30-2026" });
    return db;
  }

  it("waiting until the grace is over, then filer_missing exactly on the flag date without a new filing; the current period stays Q2", () => {
    const db = missingB();
    expect(period(db, "2026-06-30").status).toBe("no_previous");
    expect(period(db, "2026-09-30")).toMatchObject({ status: "waiting", final: 0, via: null });
    expect(kinds(db, "2026-09-30")).toEqual([]); // waiting: no diff
    // Q3 deadline Mon 2026-11-16, flagged from Thu 2026-11-19.
    expect(f13StatusesDue(db, T("2026-11-18"))).toBe(true); // last evaluated on 11-10
    runF13DailyStatuses(db, T("2026-11-18"));
    expect(period(db, "2026-09-30").status).toBe("waiting");
    expect(f13StatusesDue(db, T("2026-11-18"))).toBe(false); // once per Eastern day
    runF13DailyStatuses(db, T("2026-11-19"));
    expect(period(db, "2026-09-30")).toMatchObject({ status: "filer_missing", final: 0 });
    expect(issues(db)).toEqual([{ period: "2026-09-30", filer: B, kind: "13f_missing", resolution: null, closed: 0 }]);
    expect(latest(db)).toEqual(["A2", "B2"]);
    // B's exclusive position is "not reported", never "exited"; A's ACME/BFLD are unchanged.
    expect(kinds(db, "2026-09-30")).toEqual([
      { cusip: "004680105", kind: "unchanged" }, { cusip: "096710107", kind: "unchanged" }, { cusip: "31478B101", kind: "not_reported" },
    ]);
    expect(sends(db)).toBe(0);
  });

  it("the filer files late: flag closes, period completes via poll once, a later tick never rewrites it", () => {
    const db = missingB();
    runF13DailyStatuses(db, T("2026-11-20"));
    expect(period(db, "2026-09-30").status).toBe("filer_missing");
    put(db, "synthetic_hr_untracked", "B3", "2026-11-23", { period: "09-30-2026", filer: B });
    const done = period(db, "2026-09-30");
    expect(done).toMatchObject({ status: "complete", final: 1, via: "poll" });
    expect(issues(db)).toEqual([{ period: "2026-09-30", filer: B, kind: "13f_missing", resolution: null, closed: 1 }]);
    expect(kinds(db, "2026-09-30").find((k) => k.cusip === "31478B101")?.kind).toBe("unchanged");
    runF13DailyStatuses(db, T("2026-12-20"));
    expect(period(db, "2026-09-30")).toEqual(done);
    expect(latest(db)).toEqual(["A3", "B3"]);
  });

  it("a gap (Q1 then Q3) makes Q3 no_previous: no diff, never an 'all new'", () => {
    const db = setup();
    put(db, "synthetic_hr_older_period", "A1", "2026-05-10", { period: "03-31-2026" });
    put(db, "synthetic_hr_older_period", "A3", "2026-11-10", { period: "09-30-2026" });
    expect(period(db, "2026-09-30").status).toBe("no_previous");
    expect(kinds(db, "2026-09-30")).toEqual([]);
    expect(latest(db)).toEqual(["A3"]);
  });

  it("completed_via is recorded for backfill, and never changes once set", () => {
    const db = setup();
    put(db, "synthetic_hr_older_period", "A2", "2026-08-10", { period: "06-30-2026", via: "backfill" });
    expect(period(db, "2026-06-30").via).toBe("backfill");
    put(db, "synthetic_hra_new_holdings", "A2N", "2026-08-12", { period: "06-30-2026", via: "poll" });
    expect(period(db, "2026-06-30").via).toBe("backfill");
  });
});

describe("resolutions on the sample-like case (Q1 old filer, Q2 and Q3 the new one)", () => {
  /** Old filer X filed Q1 only; the main filer filed Q2 and Q3. Clock: 2026-12-10. */
  function switched() {
    const db = setup();
    db.prepare("INSERT INTO investor_filer (investor_id, filer_cik, label) VALUES (?, '0009999011', 'Old filer')").run(investorId(db));
    put(db, "synthetic_hr_older_period", "X1", "2026-05-10", { period: "03-31-2026", filer: "0009999011", now: "2026-12-10" });
    put(db, "synthetic_hr_older_period", "A2", "2026-08-10", { period: "06-30-2026", now: "2026-12-10" });
    put(db, "synthetic_hr_mixed", "A3", "2026-11-10", { period: "09-30-2026", now: "2026-12-10" });
    return db;
  }

  it("Q2 filer_missing, Q3 complete but its diff is present and not final; retiring the old filer from Q2 makes Q2 complete and Q3 final", () => {
    const db = switched();
    expect(period(db, "2026-06-30").status).toBe("filer_missing");
    expect(period(db, "2026-09-30")).toMatchObject({ status: "complete", final: 0 });
    expect(kinds(db, "2026-09-30").length).toBeGreaterThan(0);
    expect(db.prepare("SELECT DISTINCT note FROM f13_change WHERE period = '2026-09-30'").pluck().all()).toEqual(["previous period incomplete (filer missing)"]);
    expect(issues(db)).toEqual([{ period: "2026-06-30", filer: "0009999011", kind: "13f_missing", resolution: null, closed: 0 }]);

    retireFiler(db, "sample-activist", "0009999011", "2026-06-30", T("2026-12-10"));
    expect(period(db, "2026-06-30")).toMatchObject({ status: "complete", final: 1, via: "resolution" });
    expect(period(db, "2026-09-30")).toMatchObject({ status: "complete", final: 1 });
    expect(db.prepare("SELECT DISTINCT note FROM f13_change WHERE period = '2026-09-30'").pluck().all()).toEqual([null]);
    expect(issues(db)).toEqual([{ period: "2026-06-30", filer: "0009999011", kind: "13f_missing", resolution: "retired", closed: 1 }]);
    expect(db.prepare("SELECT f13_retired_from FROM investor_filer WHERE filer_cik = '0009999011'").pluck().get()).toBe("2026-06-30");
    expect(sends(db)).toBe(0);
  });

  it("ignoring Q2 for the old filer completes Q2 too, and a later tick does not reopen the flag", () => {
    const db = switched();
    ignoreForPeriod(db, "sample-activist", "0009999011", "2026-06-30", T("2026-12-10"));
    expect(period(db, "2026-06-30")).toMatchObject({ status: "complete", final: 1 });
    expect(issues(db)).toEqual([{ period: "2026-06-30", filer: "0009999011", kind: "13f_missing", resolution: "ignored", closed: 1 }]);
    runF13DailyStatuses(db, T("2026-12-20"));
    expect(issues(db)).toHaveLength(1);
    expect(period(db, "2026-06-30").status).toBe("complete");
  });

  it("rejects an unknown filer or a date that is not a quarter end", () => {
    const db = switched();
    expect(() => retireFiler(db, "sample-activist", "0000000001", "2026-06-30", T("2026-12-10"))).toThrow(/unknown/);
    expect(() => retireFiler(db, "sample-activist", "0009999011", "2026-06-29", T("2026-12-10"))).toThrow(/quarter end/);
    expect(() => ignoreForPeriod(db, "nope", "0009999011", "2026-06-30", T("2026-12-10"))).toThrow(/unknown/);
  });
});
