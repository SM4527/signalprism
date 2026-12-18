import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { getPollStatus, pollAll } from "@/lib/poll/poll-all";
import type { PollOptions } from "@/lib/poll/poll-company";
import { ACTIVIST_CIK, f13Xml, notifications, setupInvestorDb } from "../investors/helpers";
import { FakeSec, NOW_ISO, testClient } from "./fake-sec";

const fake = new FakeSec();
beforeAll(() => fake.start());
afterAll(() => fake.stop());
const NOW = new Date(NOW_ISO);
const LIST = `/submissions/CIK${ACTIVIST_CIK}.json`;
type Db = ReturnType<typeof setupInvestorDb>;

function setup() {
  fake.rules = [];
  fake.requests = [];
  fake.bodies.clear();
  return setupInvestorDb();
}

interface F13Entry { accession: string; filedAt: string; form: "13F-HR" | "13F-HR/A" | "13F-NT"; period: string; dir: string; }
const A = {
  old25: { accession: "0009990088-25-000001", filedAt: "2026-02-10", form: "13F-HR", period: "2025-12-31", dir: "synthetic_hr_older_period" },
  old26: { accession: "0009990088-26-000002", filedAt: "2026-08-14", form: "13F-HR", period: "2026-06-30", dir: "synthetic_hr_older_period" },
  pre23: { accession: "0009990088-22-000003", filedAt: "2026-01-05", form: "13F-HR", period: "2022-09-30", dir: "synthetic_hr_pre2023" },
  q3: { accession: "0009990088-26-000004", filedAt: "2026-11-14", form: "13F-HR", period: "2026-09-30", dir: "synthetic_hr_mixed" },
  q3r: { accession: "0009990088-26-000005", filedAt: "2026-11-20", form: "13F-HR/A", period: "2026-09-30", dir: "synthetic_hra_restatement" },
  q3n: { accession: "0009990088-26-000006", filedAt: "2026-11-22", form: "13F-HR/A", period: "2026-09-30", dir: "synthetic_hra_new_holdings" },
  // B4: a notice of the newest period, a late NEW HOLDINGS of Q2 (a stored period), and one of Q1 (never stored, not the quarter before the newest).
  q3nt: { accession: "0009990088-26-000007", filedAt: "2026-11-15", form: "13F-NT", period: "2026-09-30", dir: "synthetic_nt_followed" },
  q2n: { accession: "0009990088-26-000008", filedAt: "2026-11-25", form: "13F-HR/A", period: "2026-06-30", dir: "synthetic_hra_new_holdings" },
  q1n: { accession: "0009990088-26-000009", filedAt: "2026-11-25", form: "13F-HR/A", period: "2026-03-31", dir: "synthetic_hra_new_holdings" },
} satisfies Record<string, F13Entry>;
const dir = (a: string) => `/Archives/edgar/data/9999001/${a.replaceAll("-", "")}`;

/** Serve the filer's list with these 13F entries (with `reportDate`) on top of the sample list, and each filing's three documents. */
function serve(entries: F13Entry[]) {
  const l = JSON.parse(readFileSync(join(process.cwd(), "tests", "fixtures", "submissions", "CIK0009999001.json"), "utf8"));
  const r = l.filings.recent;
  const n = r.accessionNumber.length;
  r.reportDate = Array(n).fill("");
  r.accessionNumber.unshift(...entries.map((e) => e.accession));
  r.filingDate.unshift(...entries.map((e) => e.filedAt));
  r.form.unshift(...entries.map((e) => e.form));
  r.primaryDocument.unshift(...entries.map(() => "xslForm13F_X02/primary_doc.xml"));
  r.reportDate.unshift(...entries.map((e) => e.period));
  fake.bodies.set(LIST, JSON.stringify(l));
  for (const e of entries) {
    const d = dir(e.accession);
    // The period in the XML follows the list's, so a fixture can stand in for any quarter.
    const dated = (x: string) => x.replace(/\d{2}-\d{2}-\d{4}/g, `${e.period.slice(5, 7)}-${e.period.slice(8, 10)}-${e.period.slice(0, 4)}`);
    fake.bodies.set(`${d}/primary_doc.xml`, e.dir === "synthetic_hr_pre2023" ? f13Xml(e.dir, "primary_doc.xml") : dated(f13Xml(e.dir, "primary_doc.xml")));
    if (e.form !== "13F-NT") fake.bodies.set(`${d}/infotable.xml`, f13Xml(e.dir, "infotable.xml"));
    fake.bodies.set(`${d}/index.json`, JSON.stringify({ directory: { item: [{ name: "primary_doc.xml" }, { name: "infotable.xml" }, { name: `${e.accession}-index.htm` }] } }));
  }
}
async function poll(db: Db, client: ReturnType<typeof testClient>["client"], options: PollOptions = {}) {
  const r = await pollAll(db, client, fake.urls, NOW, options);
  if (r === "paused") throw new Error("paused");
  return r;
}
const archivePaths = () => fake.paths("/Archives/edgar/data/9999001/").map((p) => p.replace("/Archives/edgar/data/9999001/", ""));
const states = (db: Db) => db.prepare("SELECT accession_no AS a, applied, is_latest AS latest, amendment_type AS type FROM f13_filing ORDER BY filed_at").all();
const processedAcc = (db: Db) => db.prepare("SELECT accession_no FROM filer_filing_deferred WHERE processed_at IS NOT NULL AND form_type LIKE '13F%' ORDER BY accession_no").pluck().all();

describe("13F polling", () => {
  it("fetches only the newest period (original then RESTATEMENT); older and pre-2023 periods are marked processed with no request", async () => {
    const db = setup();
    serve([A.old25, A.old26, A.pre23, A.q3, A.q3r]);
    const { client } = testClient();
    await poll(db, client);
    const acc = (a: string) => a.replaceAll("-", "");
    expect(archivePaths().filter((p) => /^00099900(88)/.test(p))).toEqual([
      `${acc(A.q3.accession)}/primary_doc.xml`, `${acc(A.q3.accession)}/index.json`, `${acc(A.q3.accession)}/infotable.xml`,
      `${acc(A.q3r.accession)}/primary_doc.xml`, `${acc(A.q3r.accession)}/index.json`, `${acc(A.q3r.accession)}/infotable.xml`,
    ]);
    expect(states(db)).toEqual([
      { a: A.q3.accession, applied: 1, latest: 0, type: null },
      { a: A.q3r.accession, applied: 1, latest: 1, type: "RESTATEMENT" },
    ]);
    // Every 13F row on the list is processed, including the sample list's own one (no period): none is fetched again.
    expect(processedAcc(db)).toEqual([A.old25, A.old26, A.pre23, A.q3, A.q3r].map((e) => e.accession).concat("0009990099-26-000001").sort());
    expect(notifications(db)).toEqual([]);
    expect(db.prepare("SELECT count(*) FROM filer_parse_error WHERE accession_no LIKE '0009990088%'").pluck().get()).toBe(0);
  });

  it("an idle cycle is one request per filer", async () => {
    const db = setup();
    serve([A.old26, A.q3, A.q3r]);
    const { client } = testClient();
    await poll(db, client);
    fake.requests = [];
    await poll(db, client);
    expect(fake.requests.map((r) => r.path)).toEqual([LIST]);
  });

  it("a NEW HOLDINGS amendment is fetched like a holdings filing (primary, index, table) and applied", async () => {
    const db = setup();
    serve([A.q3, A.q3n]);
    const { client } = testClient();
    await poll(db, client);
    const n = A.q3n.accession.replaceAll("-", "");
    expect(archivePaths().filter((p) => p.startsWith(n))).toEqual([`${n}/primary_doc.xml`, `${n}/index.json`, `${n}/infotable.xml`]);
    expect(states(db)).toEqual([
      { a: A.q3.accession, applied: 1, latest: 1, type: null },
      { a: A.q3n.accession, applied: 1, latest: 1, type: "NEW HOLDINGS" },
    ]);
  });

  it("a newer period arrives later: only it is fetched, the older period keeps its rows", async () => {
    const db = setup();
    serve([A.old26]);
    const { client } = testClient();
    await poll(db, client);
    expect(db.prepare("SELECT count(*) FROM f13_holding").pluck().get()).toBe(2);
    fake.requests = [];
    serve([A.old26, A.q3]);
    await poll(db, client);
    const n = A.q3.accession.replaceAll("-", "");
    expect(archivePaths().filter((p) => /^00099900(88)/.test(p))).toEqual([`${n}/primary_doc.xml`, `${n}/index.json`, `${n}/infotable.xml`]);
    expect(states(db)).toEqual([
      { a: A.old26.accession, applied: 1, latest: 0, type: null },
      { a: A.q3.accession, applied: 1, latest: 1, type: null },
    ]);
    expect(db.prepare("SELECT count(*) FROM f13_holding WHERE f13_filing_id = (SELECT id FROM f13_filing WHERE accession_no = ?)").pluck().get(A.old26.accession)).toBe(2);
  });

  it("the older period is never fetched when the newer one is already known (the first run on a long list)", async () => {
    const db = setup();
    serve([A.old25, A.old26, A.q3]);
    const { client } = testClient();
    await poll(db, client);
    expect(archivePaths().some((p) => p.startsWith(A.old26.accession.replaceAll("-", "")) || p.startsWith(A.old25.accession.replaceAll("-", "")))).toBe(false);
  });

  it("a malformed 13F is a filer parse error; the poll goes on, does not read it again within 24 h, and stores it once fixed", async () => {
    const db = setup();
    serve([A.q3]);
    fake.bodies.set(`${dir(A.q3.accession)}/primary_doc.xml`, f13Xml("synthetic_malformed_primary", "primary_doc.xml"));
    const { client } = testClient();
    const counts = await poll(db, client);
    expect(counts.errors).toBe(0);
    expect(db.prepare("SELECT accession_no, error FROM filer_parse_error WHERE accession_no LIKE '0009990088%'").all()).toEqual([{ accession_no: A.q3.accession, error: "malformed_xml" }]);
    fake.requests = [];
    await poll(db, client);
    expect(fake.requests).toHaveLength(1);
    // Fixed upstream; the error row is due again (24 h later): the poll stores it and clears the error.
    db.prepare("UPDATE filer_parse_error SET retried_at = NULL").run();
    fake.bodies.set(`${dir(A.q3.accession)}/primary_doc.xml`, f13Xml("synthetic_hr_mixed", "primary_doc.xml"));
    await poll(db, client);
    expect(db.prepare("SELECT count(*) FROM filer_parse_error WHERE accession_no LIKE '0009990088%'").pluck().get()).toBe(0);
    expect(db.prepare("SELECT count(*) FROM f13_filing WHERE accession_no = ?").pluck().get(A.q3.accession)).toBe(1);
  });

  it("a failing filing is retried on the first poll, skipped within 24 h, and retried after (retried_at)", async () => {
    const db = setup();
    serve([A.q3]);
    const bodyPath = `${dir(A.q3.accession)}/primary_doc.xml`;
    fake.bodies.set(bodyPath, f13Xml("synthetic_malformed_primary", "primary_doc.xml"));
    const { client } = testClient();
    const at = (h: number) => new Date(NOW.getTime() + h * 3600_000);
    const pollAt = async (h: number) => {
      fake.requests = [];
      const r = await pollAll(db, client, fake.urls, at(h), {});
      if (r === "paused") throw new Error("paused");
      return archivePaths().filter((p) => p.endsWith("primary_doc.xml")).length;
    };
    const retriedAt = () => db.prepare("SELECT retried_at FROM filer_parse_error WHERE accession_no = ?").pluck().get(A.q3.accession);
    expect(await pollAt(0)).toBe(1);
    expect(retriedAt()).toBe(at(0).toISOString());
    expect(await pollAt(1)).toBe(0);
    expect(await pollAt(23)).toBe(0);
    expect(retriedAt()).toBe(at(0).toISOString());
    expect(await pollAt(24)).toBe(1);
    expect(retriedAt()).toBe(at(24).toISOString());
    expect(await pollAt(30)).toBe(0);
    // A row that predates the column (retried_at NULL) is due at once; fixed upstream, it stores and the error goes.
    db.prepare("UPDATE filer_parse_error SET retried_at = NULL").run();
    fake.bodies.set(bodyPath, f13Xml("synthetic_hr_mixed", "primary_doc.xml"));
    expect(await pollAt(31)).toBe(1);
    expect(db.prepare("SELECT count(*) FROM filer_parse_error").pluck().get()).toBe(0);
    expect(db.prepare("SELECT count(*) FROM f13_filing WHERE accession_no = ?").pluck().get(A.q3.accession)).toBe(1);
  });

  it("a filing with no information table in its index is a parse error (no_info_table)", async () => {
    const db = setup();
    serve([A.q3]);
    fake.bodies.set(`${dir(A.q3.accession)}/index.json`, JSON.stringify({ directory: { item: [{ name: "primary_doc.xml" }] } }));
    const { client } = testClient();
    await poll(db, client);
    expect(db.prepare("SELECT error FROM filer_parse_error WHERE accession_no = ?").pluck().get(A.q3.accession)).toBe("no_info_table");
  });

  it("a document that cannot be fetched is retried; after three failures it becomes a parse error and is marked processed", async () => {
    const db = setup();
    serve([A.q3]);
    fake.bodies.delete(`${dir(A.q3.accession)}/primary_doc.xml`);
    // A 404 from the fake: no body registered and no fixture of that name for this accession.
    fake.bodies.set(`${dir(A.q3.accession)}/primary_doc.xml`, "");
    fake.rules = [{ match: "primary_doc.xml", status: 500, times: 99 }];
    const { client } = testClient();
    for (let i = 1; i <= 2; i++) {
      expect((await poll(db, client)).errors).toBe(1);
      expect(db.prepare("SELECT failures FROM fetch_failure WHERE accession_no = ?").pluck().get(A.q3.accession)).toBe(i);
    }
    await poll(db, client);
    expect(db.prepare("SELECT error FROM filer_parse_error WHERE accession_no = ?").pluck().get(A.q3.accession)).toBe("fetch_failed");
    expect(processedAcc(db)).toContain(A.q3.accession);
    expect(db.prepare("SELECT last_error FROM filer_cursor").pluck().get()).toMatch(/^fetch: /);
  });

  it("three consecutive 403s pause polling, like every other SEC request", async () => {
    const db = setup();
    serve([A.q3, A.q3r, A.q3n]);
    fake.rules = [{ match: "primary_doc.xml", status: 403, times: 99 }];
    const { client } = testClient();
    await pollAll(db, client, fake.urls, NOW);
    expect(getPollStatus(db, NOW).pausedUntil).toMatch(/^2026-11-26T16:00:/);
    expect(db.prepare("SELECT count(*) FROM f13_filing").pluck().get()).toBe(0);
    expect(await pollAll(db, testClient().client, fake.urls, NOW)).toBe("paused");
  });

  it("a disabled investor's 13F are not polled", async () => {
    const db = setup();
    serve([A.q3]);
    db.prepare("UPDATE investor SET enabled = 0").run();
    const { client } = testClient();
    await poll(db, client);
    expect(db.prepare("SELECT count(*) FROM f13_filing").pluck().get()).toBe(0);
  });

  it("B4: a 13F-NT of the newest period is fetched (primary document only) and stored as a notice that counts as filed", async () => {
    const db = setup();
    serve([A.old26, A.q3nt]);
    const { client } = testClient();
    await poll(db, client);
    const n = A.q3nt.accession.replaceAll("-", "");
    expect(archivePaths().filter((p) => p.startsWith(n))).toEqual([`${n}/primary_doc.xml`]);
    expect(db.prepare("SELECT report_type AS t, applied, period_of_report AS p FROM f13_filing WHERE accession_no = ?").get(A.q3nt.accession)).toEqual({ t: "NOTICE", applied: 0, p: "2026-09-30" });
    expect(notifications(db)).toEqual([]);
  });

  it("B4: a late amendment of a period the investor already has is fetched; one of an unstored older period is not; an idle cycle is one request", async () => {
    const db = setup();
    serve([A.old26]);
    const { client } = testClient();
    await poll(db, client);
    fake.requests = [];
    serve([A.old26, A.q3, A.q2n, A.q1n]);
    await poll(db, client);
    const acc = (a: string) => a.replaceAll("-", "");
    expect(archivePaths().filter((p) => /^00099900(88)/.test(p))).toEqual([
      `${acc(A.q3.accession)}/primary_doc.xml`, `${acc(A.q3.accession)}/index.json`, `${acc(A.q3.accession)}/infotable.xml`,
      `${acc(A.q2n.accession)}/primary_doc.xml`, `${acc(A.q2n.accession)}/index.json`, `${acc(A.q2n.accession)}/infotable.xml`,
    ]);
    expect(db.prepare("SELECT count(*) FROM f13_filing WHERE accession_no = ?").pluck().get(A.q1n.accession)).toBe(0);
    expect(db.prepare("SELECT processed_at IS NOT NULL FROM filer_filing_deferred WHERE accession_no = ?").pluck().get(A.q1n.accession)).toBe(1);
    expect(db.prepare("SELECT count(*) FROM f13_position WHERE period = '2026-06-30' AND cusip = '265000106'").pluck().get()).toBe(1);
    fake.requests = [];
    await poll(db, client);
    expect(fake.requests.map((r) => r.path)).toEqual([LIST]);
    expect(notifications(db)).toEqual([]);
  });
});

describe("13F quarter summary from a live poll (B5a)", () => {
  const f13Rows = (db: Db) => db.prepare("SELECT dedup_key AS key, status, digest FROM notification_log WHERE kind = 'f13'").all();

  it("a quarter completed by a later poll queues one held summary; the filer's first poll (backfill) and mock mode never do", async () => {
    const live = { notify13f: { mock: false } };
    const db = setup();
    serve([A.old26]);
    const { client } = testClient();
    await poll(db, client, live); // the filer's first poll: backfill, nothing queued
    expect(f13Rows(db)).toEqual([]);
    serve([A.old26, A.q3]);
    await poll(db, client, live);
    expect(f13Rows(db)).toEqual([{ key: expect.stringMatching(/^f13:sum:\d+:2026-09-30$/), status: "held", digest: 1 }]);
    await poll(db, client, live);
    expect(f13Rows(db)).toHaveLength(1);

    const first = setup(); // both quarters on the first poll: all of it is backfill
    serve([A.old26, A.q3]);
    await poll(first, testClient().client, live);
    expect(f13Rows(first)).toEqual([]);

    for (const options of [{ notify13f: { mock: true } }, {}]) {
      const other = setup();
      serve([A.old26]);
      await poll(other, testClient().client, options);
      serve([A.old26, A.q3]);
      await poll(other, testClient().client, options);
      expect(f13Rows(other)).toEqual([]);
    }
  });
});
