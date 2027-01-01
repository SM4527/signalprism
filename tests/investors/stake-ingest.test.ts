import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ingestStakeFiling, stakeDecision, type StakeInput } from "@/lib/investors/stake-ingest";
import { LIMITS, formatStakeAlert } from "@/lib/notify/format";
import { ACTIVIST_CIK, investorId, notifications, setupInvestorDb, type Db } from "./helpers";

const sched = (name: string) => readFileSync(join(process.cwd(), "tests", "fixtures", "sched13", name), "utf8");
const NOW = new Date("2026-11-26T15:00:00Z");
let n = 0;

/** Ingest a fixture as a filer-list filing of the sample investor. */
function ingest(db: Db, file: string | null, form: string, filedAt: string, extra: Partial<StakeInput> = {}) {
  return ingestStakeFiling(
    db,
    { accession: `S-${++n}`, filerCik: ACTIVIST_CIK, investorId: investorId(db), formType: form, filedAt, xml: file ? sched(file) : null, historical: false, ...extra },
    NOW,
  );
}
const titles = (db: Db) => notifications(db).map((r) => JSON.parse(r.payload_json).title as string);
const digestOf = (db: Db) => db.prepare("SELECT digest FROM notification_log ORDER BY id").pluck().all();

describe("stakeDecision (plan section 7, pure)", () => {
  const d = (form: Parameters<typeof stakeDecision>[0], pct: string, prev: string | null, mode: "off" | "digest" | "push" = "digest") =>
    stakeDecision(form, pct, prev, mode, "1.0");

  it("a new 13D always pushes, high priority", () => expect(d("SCHEDULE 13D", "5.1", null)).toBe("push-high"));
  it("13D/A: +2.0 pp pushes, +0.3 pp is a digest entry, exactly 1.0 pp pushes, a decrease of 1.0 pp pushes", () => {
    expect(d("SCHEDULE 13D/A", "8", "6")).toBe("push");
    expect(d("SCHEDULE 13D/A", "8.3", "8")).toBe("digest");
    expect(d("SCHEDULE 13D/A", "9.0", "8.0")).toBe("push");
    expect(d("SCHEDULE 13D/A", "7.0", "8.0")).toBe("push");
    expect(d("SCHEDULE 13D/A", "8.9", "8.0")).toBe("digest");
  });
  it("13D/A dropping below 5% from 5% or more pushes even for a small move; staying below 5% needs the full 1.0 pp", () => {
    expect(d("SCHEDULE 13D/A", "4.9", "5.0")).toBe("push");
    expect(d("SCHEDULE 13D/A", "4.5", "4.0")).toBe("digest");
    expect(d("SCHEDULE 13D/A", "3.0", "4.5")).toBe("push");
  });
  it("13D/A without a previous %: push only on an exit (below 5), otherwise digest", () => {
    expect(d("SCHEDULE 13D/A", "4.1", null)).toBe("push");
    expect(d("SCHEDULE 13D/A", "5", null)).toBe("digest");
    expect(d("SCHEDULE 13D/A", "11.2", null)).toBe("digest");
  });
  it("13G and 13G/A follow the mode", () => {
    for (const form of ["SCHEDULE 13G", "SCHEDULE 13G/A"] as const) {
      expect(d(form, "6", null, "off")).toBe("none");
      expect(d(form, "6", "5", "digest")).toBe("digest");
      expect(d(form, "6", "5", "push")).toBe("push");
    }
  });
  it("uses decimal math: 0.1 + 0.2 style sums do not drift", () => {
    expect(stakeDecision("SCHEDULE 13D/A", "5.3", "4.3", "digest", "1.0")).toBe("push");
    expect(stakeDecision("SCHEDULE 13D/A", "10.1", "9.0", "digest", "1.1")).toBe("push");
  });
});

describe("storing a 13D/13G", () => {
  it("keeps every reporting person; the joint group is one stake filing; stake % is the investor's own person", () => {
    const db = setupInvestorDb();
    ingest(db, "synthetic_13d_joint.xml", "SCHEDULE 13D", "2026-11-19");
    expect(db.prepare("SELECT count(*) FROM stake_filing").pluck().get()).toBe(1);
    expect(db.prepare("SELECT person_cik, name, pct_of_class FROM stake_person ORDER BY id").all()).toEqual([
      { person_cik: "0009999001", name: "Sample Activist LP", pct_of_class: "9.9" },
      { person_cik: null, name: "Sample Activist GP LLC", pct_of_class: "11.4" },
      { person_cik: "0009999002", name: "Pat Sample", pct_of_class: "11.4" },
    ]);
    expect(db.prepare("SELECT stake_pct, prev_stake_pct, is_legacy FROM stake_filing").get()).toEqual({ stake_pct: "9.9", prev_stake_pct: null, is_legacy: 0 });
    expect(notifications(db)).toHaveLength(1); // one push for the group
  });

  it("no person carries the investor's CIK: the stake is the highest percent over all rows (real 13G/A)", () => {
    const db = setupInvestorDb();
    ingest(db, "0001193125-26-349143.xml", "SCHEDULE 13G/A", "2026-06-30");
    expect(db.prepare("SELECT stake_pct FROM stake_filing").pluck().get()).toBe("11.6");
    expect(db.prepare("SELECT count(*) FROM stake_person").pluck().get()).toBe(5);
  });

  it("the real 13D/A: the person with the investor's CIK is the stake (46.7)", () => {
    const db = setupInvestorDb([{ slug: "pershing-square", displayName: "Pershing Square", filers: [{ cik: "0001336528" }], enabled: true, excludeTickers: [] }]);
    ingestStakeFiling(db, { accession: "R-1", filerCik: "0001336528", investorId: investorId(db, "pershing-square"), formType: "SCHEDULE 13D/A", filedAt: "2026-06-08", xml: sched("0001140361-26-024479.xml"), historical: true }, NOW);
    expect(db.prepare("SELECT stake_pct, issuer_cik, cusip FROM stake_filing").get()).toEqual({ stake_pct: "46.7", issuer_cik: "0001981792", cusip: "44267T102" });
  });

  it("prev_stake_pct is the previous structured filing of the same investor and issuer, in filing order", () => {
    const db = setupInvestorDb();
    ingest(db, "synthetic_13d_delta_orig.xml", "SCHEDULE 13D", "2026-09-01", { historical: true });
    ingest(db, "synthetic_13d_a_plus2.xml", "SCHEDULE 13D/A", "2026-10-01", { historical: true });
    ingest(db, "synthetic_13d_a_plus03.xml", "SCHEDULE 13D/A", "2026-11-25");
    expect(db.prepare("SELECT stake_pct, prev_stake_pct FROM stake_filing ORDER BY filed_at").all()).toEqual([
      { stake_pct: "6", prev_stake_pct: null },
      { stake_pct: "8", prev_stake_pct: "6" },
      { stake_pct: "8.3", prev_stake_pct: "8" },
    ]);
    // Another investor's filing at the same issuer is not a previous one.
    const other = setupInvestorDb([{ slug: "other", displayName: "Other", filers: [{ cik: "0009999050" }], enabled: true, excludeTickers: [] }]);
    ingest(other, "synthetic_13d_delta_orig.xml", "SCHEDULE 13D", "2026-09-01", { historical: true, filerCik: "0009999050", investorId: investorId(other, "other") });
    expect(other.prepare("SELECT prev_stake_pct FROM stake_filing").pluck().get()).toBeNull();
  });

  it("the issuer becomes a followed company (active = 0, in_followed = 1) and the CUSIP map gets a confirmed 13dg row", () => {
    const db = setupInvestorDb();
    ingest(db, "synthetic_13d_new.xml", "SCHEDULE 13D", "2026-11-24");
    expect(db.prepare("SELECT active, in_followed FROM company WHERE cik = '0009700031'").get()).toEqual({ active: 0, in_followed: 1 });
    expect(db.prepare("SELECT cusip6, issuer_cik, source, confirmed FROM cusip_map").all()).toEqual([
      { cusip6: "109501", issuer_cik: "0009700031", source: "13dg", confirmed: 1 },
    ]);
  });

  it("cusip_map: a 13dg row replaces a name guess; a manual row or another issuer's 13dg row is never overwritten", () => {
    const db = setupInvestorDb();
    db.prepare("INSERT INTO cusip_map (cusip6, issuer_cik, source, confirmed, updated_at) VALUES ('109501', '0000000001', 'name', 0, 't')").run();
    ingest(db, "synthetic_13d_new.xml", "SCHEDULE 13D", "2026-11-24", { historical: true });
    expect(db.prepare("SELECT issuer_cik, source, confirmed FROM cusip_map WHERE cusip6 = '109501'").get()).toEqual({ issuer_cik: "0009700031", source: "13dg", confirmed: 1 });
    db.prepare("INSERT INTO cusip_map (cusip6, issuer_cik, source, confirmed, updated_at) VALUES ('150701', '0000000002', 'manual', 1, 't')").run();
    ingest(db, "synthetic_13d_cedar_orig.xml", "SCHEDULE 13D", "2026-11-24", { historical: true });
    expect(db.prepare("SELECT issuer_cik, source FROM cusip_map WHERE cusip6 = '150701'").get()).toEqual({ issuer_cik: "0000000002", source: "manual" });
    db.prepare("UPDATE cusip_map SET source = '13dg' WHERE cusip6 = '150701'").run();
    ingest(db, "synthetic_13d_a_below5.xml", "SCHEDULE 13D/A", "2026-11-25", { historical: true });
    expect(db.prepare("SELECT issuer_cik FROM cusip_map WHERE cusip6 = '150701'").pluck().get()).toBe("0000000002");
  });

  it("dedups by accession: a second ingest changes nothing", () => {
    const db = setupInvestorDb();
    const input = { accession: "D-1", filerCik: ACTIVIST_CIK, investorId: investorId(db), formType: "SCHEDULE 13D", filedAt: "2026-11-24", xml: sched("synthetic_13d_new.xml"), historical: false };
    expect(ingestStakeFiling(db, input, NOW)).toMatchObject({ status: "stored", alerts: 1 });
    expect(ingestStakeFiling(db, input, NOW)).toEqual({ status: "duplicate" });
    expect(db.prepare("SELECT count(*) FROM stake_filing").pluck().get()).toBe(1);
    expect(notifications(db)).toHaveLength(1);
  });

  it("an investor can also be matched through a reporting-person CIK", () => {
    const db = setupInvestorDb([
      { slug: "sample-activist", displayName: "Sample Activist LP (synthetic)", filers: [{ cik: ACTIVIST_CIK }], enabled: true, excludeTickers: [] },
      { slug: "founder", displayName: "Pat Sample", filers: [{ cik: "0009999002" }], enabled: true, excludeTickers: [] },
    ]);
    // Filed by a filer that is not on any list (an unknown filer CIK); the LP person CIK is the match.
    ingestStakeFiling(db, { accession: "M-1", filerCik: "0009999777", investorId: investorId(db, "founder"), formType: "SCHEDULE 13D", filedAt: "2026-11-19", xml: sched("synthetic_13d_joint.xml"), historical: true }, NOW);
    expect(db.prepare("SELECT investor_id FROM stake_filing").pluck().get()).toBe(investorId(db, "sample-activist"));
  });
});

describe("parse errors", () => {
  it.each(["synthetic_13d_malformed.xml", "synthetic_13d_bad_percent.xml"])("%s is a filer_parse_error, never a crash, and is not retried", (file) => {
    const db = setupInvestorDb();
    const r = ingest(db, file, "SCHEDULE 13D", "2026-11-24", { accession: "E-1" });
    expect(r).toMatchObject({ status: "parse_error" });
    expect(db.prepare("SELECT accession_no, filer_cik FROM filer_parse_error").all()).toEqual([{ accession_no: "E-1", filer_cik: ACTIVIST_CIK }]);
    expect(db.prepare("SELECT count(*) FROM stake_filing").pluck().get()).toBe(0);
    expect(ingestStakeFiling(db, { accession: "E-1", filerCik: ACTIVIST_CIK, investorId: 1, formType: "SCHEDULE 13D", filedAt: "2026-11-24", xml: "<x/>", historical: false }, NOW)).toEqual({ status: "duplicate" });
    expect(notifications(db)).toEqual([]);
  });

  it("a form type that disagrees with the list is a parse error", () => {
    const db = setupInvestorDb();
    expect(ingest(db, "synthetic_13d_new.xml", "SCHEDULE 13G", "2026-11-24")).toEqual({ status: "parse_error", error: "form_mismatch" });
  });
});

describe("legacy SC 13D / SC 13G", () => {
  it("is stored as metadata and a link only, never parsed for numbers, never alerted", () => {
    const db = setupInvestorDb();
    expect(ingest(db, null, "SC 13D", "2026-11-25", { accession: "L-1" })).toMatchObject({ status: "stored", legacy: true, alerts: 0 });
    expect(ingest(db, null, "SC 13G/A", "2026-11-25", { accession: "L-2" })).toMatchObject({ legacy: true, alerts: 0 });
    expect(db.prepare("SELECT form_type, is_legacy, issuer_cik, stake_pct, doc_url FROM stake_filing ORDER BY id").all()).toEqual([
      { form_type: "SC 13D", is_legacy: 1, issuer_cik: null, stake_pct: null, doc_url: "https://www.sec.gov/Archives/edgar/data/9999001/L1/L-1-index.htm" },
      { form_type: "SC 13G/A", is_legacy: 1, issuer_cik: null, stake_pct: null, doc_url: expect.stringContaining("L-2-index.htm") },
    ]);
    expect(db.prepare("SELECT count(*) FROM stake_person").pluck().get()).toBe(0);
    expect(notifications(db)).toEqual([]);
  });

  it("a legacy filing is not a previous %: the amendment says so", () => {
    const db = setupInvestorDb();
    ingest(db, null, "SC 13D", "2026-09-01", { accession: "L-3" });
    ingest(db, "synthetic_13d_a_plus03.xml", "SCHEDULE 13D/A", "2026-11-25");
    const row = notifications(db)[0];
    expect(JSON.parse(row.payload_json).body).toContain("previous % not available");
  });
});

describe("alerts (live filings only)", () => {
  it("a new 13D: high-priority push with the stake in the title, the Item 4 excerpt and the filing link; only title/body/url/priority stored", () => {
    const db = setupInvestorDb();
    ingest(db, "synthetic_13d_new.xml", "SCHEDULE 13D", "2026-11-24", { accession: "N-1" });
    const [row, ...rest] = notifications(db);
    expect(rest).toEqual([]);
    expect(row).toMatchObject({ kind: "stake", rule_id: null, signal_id: null, dedup_key: "inv:stake:N-1", status: "held", priority: 1 });
    const p = JSON.parse(row.payload_json);
    expect(Object.keys(p).sort()).toEqual(["body", "priority", "title", "url"]);
    expect(p.title).toBe("Sample Activist LP (synthetic) · new 13D · Brightwater Analytics Inc · 9.8%");
    expect(p.body).toContain("Stake 9.8%");
    expect(p.body).toContain("Item 4: Sample Activist LP acquired the shares for investment");
    expect(p.body).toContain("filed 2026-11-24");
    expect(p.url).toBe("https://www.sec.gov/Archives/edgar/data/9700031/N1/N-1-index.htm");
    expect(db.prepare("SELECT stake_filing_id, issuer_cik FROM notification_log").get()).toMatchObject({ issuer_cik: "0009700031" });
    expect(digestOf(db)).toEqual([0]);
  });

  it("13D/A: below 5% pushes (normal priority), +2 pp pushes, +0.3 pp is a digest entry", () => {
    const db = setupInvestorDb();
    ingest(db, "synthetic_13d_cedar_orig.xml", "SCHEDULE 13D", "2026-09-10", { historical: true });
    ingest(db, "synthetic_13d_delta_orig.xml", "SCHEDULE 13D", "2026-09-10", { historical: true });
    ingest(db, "synthetic_13d_a_below5.xml", "SCHEDULE 13D/A", "2026-11-25");
    ingest(db, "synthetic_13d_a_plus2.xml", "SCHEDULE 13D/A", "2026-11-25");
    ingest(db, "synthetic_13d_a_plus03.xml", "SCHEDULE 13D/A", "2026-11-25");
    expect(titles(db)).toEqual([
      "Sample Activist LP (synthetic) · 13D/A · Cedar Ridge Foods Corp · exit, now below 5% (8% → 4.1%)",
      "Sample Activist LP (synthetic) · 13D/A · Delta Fern Logistics Inc · 6% → 8%",
      "Sample Activist LP (synthetic) · 13D/A · Delta Fern Logistics Inc · 8% → 8.3%",
    ]);
    expect(notifications(db).map((r) => r.priority)).toEqual([0, 0, 0]);
    expect(digestOf(db)).toEqual([0, 0, 1]);
  });

  it("13D/A without a previous %: below 5 pushes, otherwise a digest entry, both saying so", () => {
    const db = setupInvestorDb();
    ingest(db, "synthetic_13d_a_below5.xml", "SCHEDULE 13D/A", "2026-11-25");
    ingest(db, "synthetic_13d_a_plus2.xml", "SCHEDULE 13D/A", "2026-11-25");
    expect(digestOf(db)).toEqual([0, 1]);
    for (const r of notifications(db)) expect(JSON.parse(r.payload_json).body).toContain("previous % not available");
  });

  describe("INVESTOR_13G_MODE", () => {
    const run = (mode: string | null) => {
      const db = setupInvestorDb();
      if (mode) db.prepare("UPDATE notification_config SET investor_13g_mode = ?").run(mode);
      ingest(db, "synthetic_13g_orig.xml", "SCHEDULE 13G", "2026-09-10", { historical: true });
      ingest(db, "synthetic_13g_a.xml", "SCHEDULE 13G/A", "2026-11-25");
      return db;
    };
    it("defaults to digest", () => {
      const db = run(null);
      expect(titles(db)).toEqual(["Sample Activist LP (synthetic) · 13G/A · Echo Lantern Media Inc · 5.5% → 6.1%"]);
      expect(digestOf(db)).toEqual([1]);
    });
    it("off: nothing", () => expect(notifications(run("off"))).toEqual([]));
    it("digest: a digest entry only", () => expect(digestOf(run("digest"))).toEqual([1]));
    it("push: a normal-priority push", () => {
      const db = run("push");
      expect(digestOf(db)).toEqual([0]);
      expect(notifications(db)[0].priority).toBe(0);
    });
  });

  it("a historical filing (backfill) is stored and never alerts, for every form", () => {
    const db = setupInvestorDb();
    ingest(db, "synthetic_13d_new.xml", "SCHEDULE 13D", "2026-11-24", { historical: true });
    ingest(db, "synthetic_13g_a.xml", "SCHEDULE 13G/A", "2026-11-24", { historical: true });
    expect(db.prepare("SELECT count(*), sum(historical) FROM stake_filing").get()).toEqual({ "count(*)": 2, "sum(historical)": 2 });
    expect(notifications(db)).toEqual([]);
  });

  it("an excluded (investor, issuer) pair is stored and shown but writes no push and no digest row; other investors still alert", () => {
    const db = setupInvestorDb([
      { slug: "sample-activist", displayName: "Sample Activist LP (synthetic)", filers: [{ cik: ACTIVIST_CIK }], enabled: true, excludeTickers: ["SMPLX"] },
      { slug: "other", displayName: "Other Fund", filers: [{ cik: "0009999050" }], enabled: true, excludeTickers: [] },
    ]);
    ingest(db, "synthetic_13d_excluded.xml", "SCHEDULE 13D", "2026-11-25");
    ingest(db, "synthetic_13d_excluded.xml", "SCHEDULE 13D/A", "2026-11-25", { xml: sched("synthetic_13d_excluded.xml").replace("SCHEDULE 13D<", "SCHEDULE 13D/A<") });
    ingest(db, "synthetic_13g_a.xml", "SCHEDULE 13G/A", "2026-11-25", { xml: sched("synthetic_13g_a.xml").replace("<issuerCik>0009700035", "<issuerCik>0009700009") });
    expect(db.prepare("SELECT count(*) FROM stake_filing WHERE issuer_cik = '0009700009'").pluck().get()).toBe(3);
    expect(notifications(db)).toEqual([]);
    ingest(db, "synthetic_13d_excluded.xml", "SCHEDULE 13D", "2026-11-25", { filerCik: "0009999050", investorId: investorId(db, "other") });
    expect(titles(db)).toEqual(["Other Fund · new 13D · SMPLX · 7.2%"]);
  });

  it("a disabled investor stores but never alerts", () => {
    const db = setupInvestorDb();
    db.prepare("UPDATE investor SET enabled = 0").run();
    ingest(db, "synthetic_13d_new.xml", "SCHEDULE 13D", "2026-11-24");
    expect(db.prepare("SELECT count(*) FROM stake_filing").pluck().get()).toBe(1);
    expect(notifications(db)).toEqual([]);
  });

  it("PUSH_PORTFOLIO_HINT: off adds nothing, flag stars a held issuer, detail adds the held-via line", () => {
    const hint = (h: string) => {
      const db = setupInvestorDb();
      db.prepare("UPDATE notification_config SET portfolio_hint = ?").run(h);
      db.prepare("INSERT INTO company (cik, ticker, name, active, in_direct, added_at) VALUES ('0009700031', 'BRWT', 'Brightwater Analytics Inc', 1, 1, 't')").run();
      ingest(db, "synthetic_13d_new.xml", "SCHEDULE 13D", "2026-11-24");
      return JSON.parse(notifications(db)[0].payload_json) as { title: string; body: string };
    };
    expect(hint("off").title).toBe("Sample Activist LP (synthetic) · new 13D · BRWT · 9.8%");
    expect(hint("off").body).not.toMatch(/Held|★/);
    expect(hint("flag").title).toBe("Sample Activist LP (synthetic) · new 13D · BRWT ★ · 9.8%");
    expect(hint("detail").body).toContain("Held directly");
    expect(hint("detail").title).not.toContain("★");
  });
});

describe("formatStakeAlert limits", () => {
  it("clips title (250), body (1024) and URL (512)", () => {
    const a = formatStakeAlert(
      {
        investor: "I".repeat(300), formType: "SCHEDULE 13D", ticker: null, issuerName: "N".repeat(300), stakePct: "9.8", prevPct: null,
        shares: "4900000", persons: ["P".repeat(400), "Q", "R", "S"], eventDate: "2026-11-18", filedAt: "2026-11-19",
        item4: "x".repeat(2000), heldVia: null, url: `https://www.sec.gov/${"u".repeat(600)}`, priority: 1,
      },
      "off",
    );
    expect(a.title.length).toBeLessThanOrEqual(LIMITS.title);
    expect(a.body.length).toBeLessThanOrEqual(LIMITS.message);
    expect(a.url!.length).toBeLessThanOrEqual(LIMITS.url);
  });
  it("shows at most 200 characters of Item 4 and names extra persons as a count", () => {
    const a = formatStakeAlert(
      { investor: "I", formType: "SCHEDULE 13D", ticker: "ACME", issuerName: "Acme", stakePct: "9.8", prevPct: null, shares: null, persons: ["A", "B", "C", "D", "E"], eventDate: null, filedAt: "2026-11-19", item4: "y".repeat(500), heldVia: null, url: "u", priority: 1 },
      "off",
    );
    expect(a.body).toContain(`Item 4: ${"y".repeat(200)}`);
    expect(a.body).not.toContain("y".repeat(201));
    expect(a.body).toContain("A, B, C +2 more");
  });
});
