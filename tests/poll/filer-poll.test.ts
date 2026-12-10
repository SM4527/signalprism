import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ingestFiling } from "@/lib/ingest";
import { getPollStatus, pollAll } from "@/lib/poll/poll-all";
import { fixtureXml } from "../sec/fixtures";
import { ACTIVIST_CIK, SAMPLE_ACTIVIST, notifications, setupInvestorDb } from "../investors/helpers";
import { FakeSec, NOW_ISO, testClient } from "./fake-sec";

const fake = new FakeSec();
beforeAll(() => fake.start());
afterAll(() => fake.stop());
const NOW = new Date(NOW_ISO);
const LIST = `/submissions/CIK${ACTIVIST_CIK}.json`;

function setup() {
  fake.rules = [];
  fake.requests = [];
  fake.bodies.clear();
  return setupInvestorDb();
}

const baseList = () => JSON.parse(readFileSync(join(process.cwd(), "tests", "fixtures", "submissions", "CIK0009999001.json"), "utf8"));
/** The fixture list with extra rows put first (newest). */
function serveList(extra: { accession: string; filedAt: string; form?: string; doc: string }[]) {
  const l = baseList();
  const r = l.filings.recent;
  r.accessionNumber.unshift(...extra.map((e) => e.accession));
  r.filingDate.unshift(...extra.map((e) => e.filedAt));
  r.form.unshift(...extra.map((e) => e.form ?? "4"));
  r.primaryDocument.unshift(...extra.map((e) => `xslF345X05/${e.doc}`));
  fake.bodies.set(LIST, JSON.stringify(l));
}

/** One poll that must not be skipped as paused. */
async function poll(db: ReturnType<typeof setupInvestorDb>, client: ReturnType<typeof testClient>["client"]) {
  const r = await pollAll(db, client, fake.urls, NOW);
  if (r === "paused") throw new Error("paused");
  return r;
}

const archives = () => fake.paths("/Archives").map((p) => p.split("/").pop());

describe("filer polling", () => {
  it("first poll: one list request, then the Form 4s of the window oldest first, then the 13D/13G; 13F only recorded", async () => {
    const db = setup();
    const { client } = testClient();
    const counts = await poll(db, client);
    expect(counts).toEqual({ filingsNew: 6, signalsNew: 4, errors: 0 }); // 4 Form 4s, the 13D/A, the legacy SC 13G
    expect(archives()).toEqual([
      "synthetic_investor_buy_large.xml",
      "synthetic_investor_buy_small.xml",
      "synthetic_investor_excluded.xml",
      "synthetic_investor_buy_large_4a.xml",
      "synthetic_13d_a_plus2.xml",
    ]);
    expect(fake.paths(LIST)).toHaveLength(1);
    expect(fake.paths("older.xml")).toEqual([]); // outside the 13-month window
    expect(db.prepare("SELECT form_type FROM filer_filing_deferred ORDER BY form_type").pluck().all()).toEqual(["13F-HR", "SC 13G", "SCHEDULE 13D/A"]);
    expect(db.prepare("SELECT backfill_done, last_error FROM filer_cursor WHERE filer_cik = ?").get(ACTIVIST_CIK)).toEqual({ backfill_done: 1, last_error: null });
    expect(fake.paths("sc13g")).toEqual([]); // a legacy filing is stored from the list, never fetched
    expect(fake.paths("primary_doc")).toEqual([]); // the 13F stays deferred
  });

  it("backfill never pushes, even for a buy above the threshold", async () => {
    const db = setup();
    const { client } = testClient();
    await poll(db, client);
    expect(db.prepare("SELECT count(*) FROM signal WHERE investor_id IS NOT NULL").pluck().get()).toBe(4);
    expect(db.prepare("SELECT count(*) FROM signal WHERE investor_id IS NOT NULL AND historical = 0").pluck().get()).toBe(0);
    expect(notifications(db)).toEqual([]);
  });

  it("an idle cycle is exactly one request per filer", async () => {
    const db = setup();
    const { client } = testClient();
    await poll(db, client);
    fake.requests = [];
    const counts = await poll(db, client);
    expect(counts).toEqual({ filingsNew: 0, signalsNew: 0, errors: 0 });
    expect(fake.requests.map((r) => r.path)).toEqual([LIST]);
  });

  it("a filing that appears after the backfill is live and pushes when it is a buy of $1M or more", async () => {
    const db = setup();
    const { client } = testClient();
    await poll(db, client);
    serveList([{ accession: "0009990099-26-000020", filedAt: "2026-11-26", doc: "synthetic_investor_joint.xml" }]);
    fake.requests = [];
    const counts = await poll(db, client);
    expect(counts.filingsNew).toBe(1);
    expect(fake.requests).toHaveLength(2); // the list, then the one new Form 4
    const rows = notifications(db);
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0].payload_json).title).toContain("buys MRLW");
  });

  it("dedups by accession across the issuer path and the filer path", async () => {
    const db = setup();
    const { client } = testClient();
    // The issuer path stored it first.
    ingestFiling(db, { accession: "0009990099-26-000002", filedAt: "2026-11-19", issuerCik: "0009700001", xml: fixtureXml("synthetic_investor_buy_large.xml"), historical: true }, { now: NOW });
    const counts = await poll(db, client);
    expect(counts.filingsNew).toBe(5);
    expect(archives()).not.toContain("synthetic_investor_buy_large.xml");
    expect(db.prepare("SELECT count(*) FROM filing WHERE accession_no = '0009990099-26-000002'").pluck().get()).toBe(1);
    expect(db.prepare("SELECT count(*) FROM signal s JOIN filing f ON f.id = s.filing_id WHERE f.accession_no = '0009990099-26-000002'").pluck().get()).toBe(1);
  });

  it("a malformed Form 4 becomes a filer parse error once and is never fetched again", async () => {
    const db = setup();
    const { client } = testClient();
    serveList([{ accession: "0009990099-26-000030", filedAt: "2026-11-26", doc: "synthetic_malformed.xml" }]);
    const first = await poll(db, client);
    expect(first.errors).toBe(0);
    expect(db.prepare("SELECT accession_no, filer_cik FROM filer_parse_error").all()).toEqual([{ accession_no: "0009990099-26-000030", filer_cik: ACTIVIST_CIK }]);
    expect(db.prepare("SELECT count(*) FROM filing WHERE parse_error IS NOT NULL").pluck().get()).toBe(0);
    fake.requests = [];
    await poll(db, client);
    expect(fake.requests).toHaveLength(1);
  });

  it("a disabled investor's filers are not polled", async () => {
    const db = setup();
    db.prepare("UPDATE investor SET enabled = 0").run();
    const { client } = testClient();
    await poll(db, client);
    expect(fake.requests).toEqual([]);
  });

  it("retries a 503 with backoff and carries on", async () => {
    const db = setup();
    fake.rules = [{ match: LIST, status: 503, times: 1 }];
    const { client, waits } = testClient();
    const counts = await poll(db, client);
    expect(counts.filingsNew).toBe(6);
    expect(waits.length).toBeGreaterThan(0);
  });

  it("three 403s pause SEC: the run records the pause, nothing is ingested, and the next run is skipped", async () => {
    fake.rules = [{ match: "/submissions/", status: 403, times: 9 }];
    fake.requests = [];
    fake.bodies.clear();
    // The pause comes on the third consecutive 403, so three filers are polled in one run.
    const db = setupInvestorDb([
      SAMPLE_ACTIVIST,
      ...["0009999050", "0009999051"].map((cik, i) => ({ slug: `x${i}`, displayName: `X${i}`, filers: [{ cik }], enabled: true, excludeTickers: [] })),
    ]);
    const { client } = testClient();
    const counts = await poll(db, client);
    expect(counts).toMatchObject({ filingsNew: 0 });
    expect(getPollStatus(db, NOW).pausedUntil).not.toBeNull();
    expect(await pollAll(db, client, fake.urls, NOW)).toBe("paused");
  });

  it("a failed list request leaves the investor in backfill, with an error class only", async () => {
    const db = setup();
    fake.bodies.set(LIST, "not json");
    const { client } = testClient();
    const counts = await poll(db, client);
    expect(counts.errors).toBe(1);
    expect(db.prepare("SELECT backfill_done, last_error FROM filer_cursor").get()).toEqual({ backfill_done: 0, last_error: "submissions: SyntaxError" });
  });
});
