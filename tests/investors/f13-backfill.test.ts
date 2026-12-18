import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { recomputeF13Positions } from "@/lib/investors/f13-positions";
import { BackfillUsageError, backfillF13Period, type BackfillOptions } from "@/lib/investors/f13-backfill";
import { getInvestor, investorsForIssuer, listInvestors, listUnresolvedCusips } from "@/lib/queries/investors";
import { pollAll } from "@/lib/poll/poll-all";
import { ACTIVIST_CIK, f13Xml, investorId, notifications, setupInvestorDb } from "./helpers";
import { FakeSec, NOW_ISO, testClient } from "../poll/fake-sec";

const fake = new FakeSec();
beforeAll(() => fake.start());
afterAll(() => fake.stop());
const NOW = new Date(NOW_ISO);
const LIST = `/submissions/CIK${ACTIVIST_CIK}.json`;
type Db = ReturnType<typeof setupInvestorDb>;

interface Entry { accession: string; filedAt: string; form: "13F-HR" | "13F-HR/A" | "13F-NT"; period: string; dir: string }
const E = {
  q2: { accession: "0009990088-26-000002", filedAt: "2026-08-14", form: "13F-HR", period: "2026-06-30", dir: "synthetic_hr_older_period" },
  q2r: { accession: "0009990088-26-000007", filedAt: "2026-09-02", form: "13F-HR/A", period: "2026-06-30", dir: "synthetic_hra_restatement" },
  q2n: { accession: "0009990088-26-000008", filedAt: "2026-09-10", form: "13F-HR/A", period: "2026-06-30", dir: "synthetic_hra_new_holdings" },
  q3: { accession: "0009990088-26-000004", filedAt: "2026-11-14", form: "13F-HR", period: "2026-09-30", dir: "synthetic_hr_mixed" },
  q2nt: { accession: "0009990088-26-000011", filedAt: "2026-08-14", form: "13F-NT", period: "2026-06-30", dir: "synthetic_nt_followed" },
} satisfies Record<string, Entry>;
const dir = (a: string) => `/Archives/edgar/data/9999001/${a.replaceAll("-", "")}`;

function setup() {
  fake.rules = [];
  fake.requests = [];
  fake.bodies.clear();
  return setupInvestorDb();
}

/** The filer's list with these 13F entries (with `reportDate`) on top of the sample list, and each filing's documents. */
function serve(entries: Entry[]) {
  const l = JSON.parse(readFileSync(join(process.cwd(), "tests", "fixtures", "submissions", "CIK0009999001.json"), "utf8"));
  const r = l.filings.recent;
  r.reportDate = Array(r.accessionNumber.length).fill("");
  r.accessionNumber.unshift(...entries.map((e) => e.accession));
  r.filingDate.unshift(...entries.map((e) => e.filedAt));
  r.form.unshift(...entries.map((e) => e.form));
  r.primaryDocument.unshift(...entries.map(() => "xslForm13F_X02/primary_doc.xml"));
  r.reportDate.unshift(...entries.map((e) => e.period));
  fake.bodies.set(LIST, JSON.stringify(l));
  for (const e of entries) {
    const d = dir(e.accession);
    const dated = (x: string) => x.replace(/\d{2}-\d{2}-\d{4}/g, `${e.period.slice(5, 7)}-${e.period.slice(8, 10)}-${e.period.slice(0, 4)}`);
    fake.bodies.set(`${d}/primary_doc.xml`, dated(f13Xml(e.dir, "primary_doc.xml")));
    if (e.form !== "13F-NT") fake.bodies.set(`${d}/infotable.xml`, f13Xml(e.dir, "infotable.xml"));
    fake.bodies.set(`${d}/index.json`, JSON.stringify({ directory: { item: [{ name: "primary_doc.xml" }, { name: "infotable.xml" }, { name: `${e.accession}-index.htm` }] } }));
  }
}

const urls = () => fake.urls;
async function run(db: Db, opts: Partial<BackfillOptions> & { period: string }) {
  const { client } = testClient();
  const lines: string[] = [];
  const counts = await backfillF13Period(db, client, urls(), { refetch: false, dryRun: false, ...opts }, NOW, (l) => lines.push(l));
  return { counts, lines, text: lines.join("\n") };
}
const paths = () => fake.requests.map((r) => r.path.replace("/Archives/edgar/data/9999001/", ""));
const acc = (e: Entry) => e.accession.replaceAll("-", "");
async function livePoll(db: Db) {
  const { client } = testClient();
  const r = await pollAll(db, client, fake.urls, NOW);
  if (r === "paused") throw new Error("paused");
}

/** What live polling and the alerts hang on, plus what the readers show. */
function live(db: Db) {
  const issuers = db.prepare("SELECT DISTINCT issuer_cik FROM cusip_map ORDER BY issuer_cik").pluck().all() as string[];
  return {
    cursors: db.prepare("SELECT * FROM filer_cursor ORDER BY filer_cik").all(),
    deferred: db.prepare("SELECT * FROM filer_filing_deferred ORDER BY accession_no").all(),
    fetchFailures: db.prepare("SELECT * FROM fetch_failure").all(),
    notifications: notifications(db),
    latest: db.prepare("SELECT accession_no, is_latest FROM f13_filing WHERE is_latest = 1").all(),
    detail: getInvestor(db, "sample-activist"),
    list: listInvestors(db),
    cards: issuers.map((c) => investorsForIssuer(db, c)),
    unresolved: listUnresolvedCusips(db, { includeDismissed: true }),
    signals: db.prepare("SELECT id, score, superinvestor_json FROM signal ORDER BY id").all(),
  };
}
const stored = (db: Db) => db.prepare("SELECT accession_no AS a, period_of_report AS period, applied, is_latest AS latest FROM f13_filing ORDER BY filed_at, id").all();
const rowCount = (db: Db) => db.prepare("SELECT count(*) FROM f13_holding").pluck().get() as number;
const writes = (db: Db) => ({
  filings: db.prepare("SELECT * FROM f13_filing ORDER BY id").all(),
  holdings: rowCount(db),
  positions: db.prepare("SELECT count(*) FROM f13_position").pluck().get(),
  periods: db.prepare("SELECT * FROM f13_period").all(),
  errors: db.prepare("SELECT count(*) FROM filer_parse_error").pluck().get(),
});

describe("backfill:13f", () => {
  it("stores an older period after Q3 is live: the readers, flags, cursors, queue and alerts are exactly as they were", async () => {
    const db = setup();
    serve([E.q3]);
    await livePoll(db);
    const before = live(db);
    expect(before.detail?.f13?.period).toBe("2026-09-30");
    serve([E.q2, E.q3]);
    fake.requests = [];
    const r = await run(db, { period: "2026-06-30" });
    expect(r.counts).toMatchObject({ filers: 1, stored: 1, errors: 0, differences: 0 });
    expect(paths()).toEqual([LIST, `${acc(E.q2)}/primary_doc.xml`, `${acc(E.q2)}/index.json`, `${acc(E.q2)}/infotable.xml`]);
    expect(stored(db)).toEqual([
      { a: E.q2.accession, period: "2026-06-30", applied: 1, latest: 0 },
      { a: E.q3.accession, period: "2026-09-30", applied: 1, latest: 1 },
    ]);
    expect(db.prepare("SELECT count(*) FROM f13_position WHERE period = '2026-06-30'").pluck().get()).toBeGreaterThan(0);
    expect(live(db)).toEqual(before);
    expect(notifications(db)).toEqual([]);
  });

  it("is idempotent: a second run reads only the list and stores nothing", async () => {
    const db = setup();
    serve([E.q2]);
    await run(db, { period: "2026-06-30" });
    const snap = writes(db);
    fake.requests = [];
    const r = await run(db, { period: "2026-06-30" });
    expect(r.counts).toMatchObject({ stored: 0, alreadyStored: 1 });
    expect(paths()).toEqual([LIST]);
    expect(writes(db)).toEqual(snap);
  });

  it("fetches a period's filings oldest first, applies NEW HOLDINGS (its table is fetched and its rows join the report), and the RESTATEMENT replaces", async () => {
    const db = setup();
    serve([E.q2n, E.q2r, E.q2]);
    const r = await run(db, { period: "2026-06-30" });
    expect(r.counts.stored).toBe(3);
    expect(paths().filter((p) => p !== LIST)).toEqual([
      ...["primary_doc.xml", "index.json", "infotable.xml"].map((f) => `${acc(E.q2)}/${f}`),
      ...["primary_doc.xml", "index.json", "infotable.xml"].map((f) => `${acc(E.q2r)}/${f}`),
      ...["primary_doc.xml", "index.json", "infotable.xml"].map((f) => `${acc(E.q2n)}/${f}`),
    ]);
    expect(stored(db).map((f) => [(f as { a: string }).a, (f as { applied: number }).applied])).toEqual([[E.q2.accession, 1], [E.q2r.accession, 1], [E.q2n.accession, 1]]);
    expect(db.prepare("SELECT count(*) FROM f13_holding WHERE f13_filing_id = (SELECT id FROM f13_filing WHERE accession_no = ?)").pluck().get(E.q2n.accession)).toBeGreaterThan(0);
    expect(r.text).not.toContain("not applied");
  });

  it("--dry-run reads and prints but writes nothing", async () => {
    const db = setup();
    serve([E.q2, E.q2r]);
    const snap = writes(db);
    const r = await run(db, { period: "2026-06-30", dryRun: true });
    expect(r.counts).toMatchObject({ stored: 2, errors: 0 });
    expect(r.text).toContain("would store");
    expect(writes(db)).toEqual(snap);
    expect(notifications(db)).toEqual([]);
  });

  it("a period that is not on the filer's list is reported, with no further request", async () => {
    const db = setup();
    serve([E.q3]);
    const r = await run(db, { period: "2026-03-31" });
    expect(r.counts).toMatchObject({ notOnList: 1, stored: 0, errors: 0 });
    expect(r.text).toContain("no 13F-HR, 13F-HR/A or 13F-NT for 2026-03-31");
    expect(paths()).toEqual([LIST]);
  });

  it("a fetch failure stores nothing, records nothing and says to run again; a parse error is recorded like the poll does", async () => {
    const db = setup();
    serve([E.q2]);
    fake.rules = [{ match: `${acc(E.q2)}/infotable.xml`, status: 404, times: 99 }] as typeof fake.rules;
    const failed = await run(db, { period: "2026-06-30" });
    expect(failed.counts.errors).toBe(1);
    expect(failed.text).toContain("run again");
    expect(db.prepare("SELECT count(*) FROM f13_filing").pluck().get()).toBe(0);
    expect(db.prepare("SELECT count(*) FROM fetch_failure").pluck().get()).toBe(0);
    fake.rules = [];
    fake.bodies.set(`${dir(E.q2.accession)}/infotable.xml`, f13Xml("synthetic_hr_bad_value", "infotable.xml"));
    const bad = await run(db, { period: "2026-06-30" });
    expect(bad.counts.errors).toBe(1);
    expect(bad.text).toContain("parse error (number)");
    expect(db.prepare("SELECT count(*) FROM filer_parse_error").pluck().get()).toBe(1);
  });

  it("a filing with a recorded parse error is read again by backfill (with and without --refetch): stored, error cleared, status recomputed", async () => {
    for (const refetch of [false, true]) {
      const db = setup();
      serve([E.q2nt]);
      fake.bodies.set(`${dir(E.q2nt.accession)}/primary_doc.xml`, "<broken");
      const bad = await run(db, { period: "2026-06-30", refetch });
      expect(bad.counts.errors).toBe(1);
      expect(db.prepare("SELECT error FROM filer_parse_error WHERE accession_no = ?").pluck().get(E.q2nt.accession)).toBe("malformed_xml");
      expect(db.prepare("SELECT count(*) FROM f13_period").pluck().get()).toBe(0);
      // Now the real-world shape that used to fail: an empty summaryPage.
      fake.bodies.set(`${dir(E.q2nt.accession)}/primary_doc.xml`, f13Xml("synthetic_nt_empty_summary", "primary_doc.xml").replace(/09-30-2026/g, "06-30-2026"));
      const fixed = await run(db, { period: "2026-06-30", refetch });
      expect(fixed.text).not.toContain("parse error is recorded");
      expect(fixed.counts).toMatchObject({ stored: 1, errors: 0 });
      expect(db.prepare("SELECT count(*) FROM filer_parse_error").pluck().get()).toBe(0);
      expect(db.prepare("SELECT report_type, applied FROM f13_filing WHERE accession_no = ?").get(E.q2nt.accession)).toEqual({ report_type: "NOTICE", applied: 0 });
      expect(db.prepare("SELECT status FROM f13_period WHERE period = '2026-06-30'").pluck().get()).toBeTruthy();
    }
  });

  it("the live poll still ignores an older period: after a backfill it asks only for the list", async () => {
    const db = setup();
    serve([E.q2, E.q3]);
    await livePoll(db);
    fake.requests = [];
    await run(db, { period: "2026-06-30" });
    fake.requests = [];
    await livePoll(db);
    expect(paths()).toEqual([LIST]);
  });

  it("rejects an unknown investor, a disabled one, and a period that is not a quarter end or is too old", async () => {
    const db = setup();
    serve([E.q2]);
    await expect(run(db, { period: "2026-06-30", investorSlug: "nobody" })).rejects.toBeInstanceOf(BackfillUsageError);
    db.prepare("UPDATE investor SET enabled = 0").run();
    await expect(run(db, { period: "2026-06-30", investorSlug: "sample-activist" })).rejects.toThrow(/disabled/);
    db.prepare("UPDATE investor SET enabled = 1").run();
    await expect(run(db, { period: "2026-06-29" })).rejects.toThrow(/quarter end/);
    await expect(run(db, { period: "2022-09-30" })).rejects.toThrow(/or later/);
    expect(fake.requests).toEqual([]);
    expect((await run(db, { period: "2026-06-30", investorSlug: "sample-activist" })).counts.filers).toBe(1);
  });
});

describe("backfill:13f --refetch", () => {
  /** A Q3 as 0.6.x stored it: SH rows only. */
  async function legacy() {
    const db = setup();
    serve([E.q3]);
    await run(db, { period: "2026-09-30" });
    db.prepare("DELETE FROM f13_holding WHERE put_call IS NOT NULL OR ssh_prn_type <> 'SH'").run();
    return db;
  }
  const holdingsOf = (db: Db) => db.prepare("SELECT cusip, shares, value_usd FROM f13_holding WHERE put_call IS NULL AND ssh_prn_type = 'SH' ORDER BY cusip").all();

  it("adds the put/call and PRN rows 0.6.x skipped; the holdings come out identical", async () => {
    const db = await legacy();
    expect(rowCount(db)).toBe(5);
    const holdings = holdingsOf(db);
    const live0 = live(db);
    fake.requests = [];
    const r = await run(db, { period: "2026-09-30", refetch: true });
    expect(r.counts).toMatchObject({ rowsAdded: 2, differences: 0, errors: 0, stored: 0 });
    expect(rowCount(db)).toBe(7);
    expect(holdingsOf(db)).toEqual(holdings);
    expect(db.prepare("SELECT put_call, ssh_prn_type FROM f13_holding WHERE put_call IS NOT NULL OR ssh_prn_type <> 'SH' ORDER BY ssh_prn_type").all()).toEqual([{ put_call: null, ssh_prn_type: "PRN" }, { put_call: "Put", ssh_prn_type: "SH" }]);
    expect(live(db)).toEqual(live0);
    // Again: nothing left to add.
    expect((await run(db, { period: "2026-09-30", refetch: true })).counts.rowsAdded).toBe(0);
    expect(rowCount(db)).toBe(7);
  });

  it("--dry-run --refetch says what it would add and adds nothing", async () => {
    const db = await legacy();
    const r = await run(db, { period: "2026-09-30", refetch: true, dryRun: true });
    expect(r.counts.rowsAdded).toBe(2);
    expect(r.text).toContain("would be added");
    expect(rowCount(db)).toBe(5);
  });

  it("a holdings difference is reported and the filing is left untouched", async () => {
    const db = await legacy();
    db.prepare("UPDATE f13_holding SET shares = '1' WHERE cusip = '096710107'").run();
    recomputeF13Positions(db, investorId(db));
    const snap = writes(db);
    const r = await run(db, { period: "2026-09-30", refetch: true });
    expect(r.counts).toMatchObject({ differences: 1, rowsAdded: 0 });
    expect(r.text).toContain("HOLDINGS DIFFER");
    expect(r.text).toContain("096710107: stored 1 sh");
    expect(writes(db)).toEqual(snap);
  });

  it("an applied NEW HOLDINGS is re-read like any holdings filing: identical holdings, nothing to add", async () => {
    const db = setup();
    serve([E.q2n]);
    await run(db, { period: "2026-06-30" });
    fake.requests = [];
    const r = await run(db, { period: "2026-06-30", refetch: true });
    expect(r.text).toContain("holdings identical");
    expect(r.counts).toMatchObject({ rowsAdded: 0, newHoldingsApplied: 0, differences: 0 });
  });
});

describe("backfill:13f, B4: notices and unapplied NEW HOLDINGS", () => {
  it("stores a 13F-NT of the period with its primary document only, records completed_via = backfill, sends nothing", async () => {
    const db = setup();
    serve([E.q2nt]);
    const r = await run(db, { period: "2026-06-30" });
    expect(r.counts).toMatchObject({ stored: 1, errors: 0 });
    expect(paths()).toEqual([LIST, `${acc(E.q2nt)}/primary_doc.xml`]);
    expect(db.prepare("SELECT report_type AS t, applied FROM f13_filing").get()).toEqual({ t: "NOTICE", applied: 0 });
    expect(db.prepare("SELECT status, completed_via AS via FROM f13_period WHERE period = '2026-06-30'").get()).toEqual({ status: "no_previous", via: "backfill" });
    expect(notifications(db)).toEqual([]);
  });

  it("--refetch applies a stored NEW HOLDINGS (applied = 0) from its table; --dry-run says so and writes nothing; a second run finds it identical", async () => {
    const db = setup();
    serve([E.q2]);
    await run(db, { period: "2026-06-30" });
    // The NEW HOLDINGS was stored the way 0.6.x did: metadata only, no rows, applied = 0.
    serve([E.q2, E.q2n]);
    db.prepare(
      `INSERT INTO f13_filing (accession_no, investor_id, filer_cik, period_of_report, filed_at, amendment_type, applied, is_latest, doc_url, created_at)
       VALUES (?, ?, ?, '2026-06-30', ?, 'NEW HOLDINGS', 0, 0, 'u', 't')`,
    ).run(E.q2n.accession, investorId(db), ACTIVIST_CIK, E.q2n.filedAt);
    const snap = writes(db);
    const dry = await run(db, { period: "2026-06-30", refetch: true, dryRun: true });
    expect(dry.text).toContain("NEW HOLDINGS would be applied");
    expect(dry.counts.newHoldingsApplied).toBe(1);
    expect(writes(db)).toEqual(snap);
    const real = await run(db, { period: "2026-06-30", refetch: true });
    expect(real.text).toContain("NEW HOLDINGS applied");
    expect(db.prepare("SELECT applied FROM f13_filing WHERE accession_no = ?").pluck().get(E.q2n.accession)).toBe(1);
    expect(db.prepare("SELECT count(*) FROM f13_position WHERE period = '2026-06-30' AND cusip = '265000106'").pluck().get()).toBe(1);
    const again = await run(db, { period: "2026-06-30", refetch: true });
    expect(again.counts).toMatchObject({ newHoldingsApplied: 0, differences: 0 });
    expect(notifications(db)).toEqual([]);
  });
});
