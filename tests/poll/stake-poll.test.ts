import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { pollAll } from "@/lib/poll/poll-all";
import { ACTIVIST_CIK, notifications, setupInvestorDb } from "../investors/helpers";
import { FakeSec, NOW_ISO, testClient } from "./fake-sec";

const fake = new FakeSec();
beforeAll(() => fake.start());
afterAll(() => fake.stop());
const NOW = new Date(NOW_ISO); // 2026-11-26: filings from 2026-11-19 on are inside the 7-day alert window
const LIST = `/submissions/CIK${ACTIVIST_CIK}.json`;

function setup() {
  fake.rules = [];
  fake.requests = [];
  fake.bodies.clear();
  return setupInvestorDb();
}

type Extra = { accession: string; filedAt: string; form: string; doc: string };
const baseList = () => JSON.parse(readFileSync(join(process.cwd(), "tests", "fixtures", "submissions", "CIK0009999001.json"), "utf8"));
function serveList(extra: Extra[]) {
  const l = baseList();
  const r = l.filings.recent;
  r.accessionNumber.unshift(...extra.map((e) => e.accession));
  r.filingDate.unshift(...extra.map((e) => e.filedAt));
  r.form.unshift(...extra.map((e) => e.form));
  r.primaryDocument.unshift(...extra.map((e) => (e.form.startsWith("SC ") ? e.doc : `xslSCHEDULE_13D_X02/${e.doc}`)));
  fake.bodies.set(LIST, JSON.stringify(l));
}
async function poll(db: ReturnType<typeof setupInvestorDb>, client: ReturnType<typeof testClient>["client"]) {
  const r = await pollAll(db, client, fake.urls, NOW);
  if (r === "paused") throw new Error("paused");
  return r;
}
const archives = () => fake.paths("/Archives").map((p) => p.split("/").pop());
const stakes = (db: ReturnType<typeof setupInvestorDb>) =>
  db.prepare("SELECT accession_no, form_type, historical, is_legacy FROM stake_filing ORDER BY filed_at, accession_no").all();

describe("13D/13G polling", () => {
  it("the first poll (backfill) stores the 13D/A and the legacy SC 13G and never pushes, even for a filing from yesterday", async () => {
    const db = setup();
    const { client } = testClient();
    await poll(db, client);
    expect(stakes(db)).toEqual([
      { accession_no: "0009990099-26-000000", form_type: "SC 13G", historical: 1, is_legacy: 1 },
      { accession_no: "0009990099-26-000006", form_type: "SCHEDULE 13D/A", historical: 1, is_legacy: 0 },
    ]);
    expect(notifications(db)).toEqual([]);
    expect(db.prepare("SELECT count(*) FROM filer_filing_deferred").pluck().get()).toBe(3); // the deferred record stays, 13F included
  });

  it("after the backfill, a 13D filed within 7 days pushes; one filed 7 days before processing still does; 8 days does not", async () => {
    const db = setup();
    const { client } = testClient();
    await poll(db, client);
    serveList([
      { accession: "0009990099-26-000040", filedAt: "2026-11-24", form: "SCHEDULE 13D", doc: "synthetic_13d_new.xml" }, // 2 days: live
      { accession: "0009990099-26-000041", filedAt: "2026-11-19", form: "SCHEDULE 13D", doc: "synthetic_13d_cedar_orig.xml" }, // 7 days: live
      { accession: "0009990099-26-000042", filedAt: "2026-11-18", form: "SCHEDULE 13D", doc: "synthetic_13d_delta_orig.xml" }, // 8 days: historical
    ]);
    fake.requests = [];
    const counts = await poll(db, client);
    expect(counts.filingsNew).toBe(3);
    expect(archives()).toEqual(["synthetic_13d_delta_orig.xml", "synthetic_13d_cedar_orig.xml", "synthetic_13d_new.xml"]); // oldest first
    expect(stakes(db).slice(-4)).toEqual([
      { accession_no: "0009990099-26-000042", form_type: "SCHEDULE 13D", historical: 1, is_legacy: 0 },
      { accession_no: "0009990099-26-000041", form_type: "SCHEDULE 13D", historical: 0, is_legacy: 0 },
      { accession_no: "0009990099-26-000040", form_type: "SCHEDULE 13D", historical: 0, is_legacy: 0 },
      { accession_no: "0009990099-26-000006", form_type: "SCHEDULE 13D/A", historical: 1, is_legacy: 0 },
    ]);
    const rows = notifications(db).map((r) => JSON.parse(r.payload_json).title as string);
    expect(rows).toEqual([
      "Sample Activist LP (synthetic) · new 13D · Cedar Ridge Foods Corp · 8%",
      "Sample Activist LP (synthetic) · new 13D · Brightwater Analytics Inc · 9.8%",
    ]);
  });

  it("an idle cycle is one request per filer; stored 13D/13G are not fetched again", async () => {
    const db = setup();
    const { client } = testClient();
    await poll(db, client);
    fake.requests = [];
    await poll(db, client);
    expect(fake.requests.map((r) => r.path)).toEqual([LIST]);
  });

  it("a legacy filing and the 13F are never fetched", async () => {
    const db = setup();
    const { client } = testClient();
    await poll(db, client);
    expect(fake.paths("sc13g")).toEqual([]);
    expect(fake.paths("primary_doc")).toEqual([]);
    expect(db.prepare("SELECT count(*) FROM stake_filing WHERE accession_no = '0009990099-26-000001'").pluck().get()).toBe(0);
  });

  it("a malformed 13D is a filer parse error once and never fetched again; the poll goes on", async () => {
    const db = setup();
    const { client } = testClient();
    await poll(db, client);
    serveList([
      { accession: "0009990099-26-000050", filedAt: "2026-11-25", form: "SCHEDULE 13D", doc: "synthetic_13d_malformed.xml" },
      { accession: "0009990099-26-000051", filedAt: "2026-11-25", form: "SCHEDULE 13D", doc: "synthetic_13d_new.xml" },
    ]);
    const counts = await poll(db, client);
    expect(counts.errors).toBe(0);
    expect(db.prepare("SELECT accession_no, error FROM filer_parse_error").all()).toEqual([{ accession_no: "0009990099-26-000050", error: "malformed_xml" }]);
    expect(notifications(db)).toHaveLength(1);
    fake.requests = [];
    await poll(db, client);
    expect(fake.requests).toHaveLength(1);
  });

  it("a document that cannot be fetched is retried, and after three failures becomes a parse error; the failure keeps its historical flag", async () => {
    const db = setup();
    const { client } = testClient();
    await poll(db, client);
    serveList([{ accession: "0009990099-26-000060", filedAt: "2026-11-25", form: "SCHEDULE 13D", doc: "missing.xml" }]);
    for (let i = 1; i <= 2; i++) {
      const c = await poll(db, client);
      expect(c.errors).toBe(1);
      expect(db.prepare("SELECT failures FROM fetch_failure WHERE accession_no = '0009990099-26-000060'").pluck().get()).toBe(i);
    }
    await poll(db, client);
    expect(db.prepare("SELECT accession_no, error FROM filer_parse_error").all()).toEqual([{ accession_no: "0009990099-26-000060", error: "fetch_failed" }]);
    expect(db.prepare("SELECT last_error FROM filer_cursor").pluck().get()).toBe("fetch: SecHttpError");
    expect(notifications(db)).toEqual([]);
  });

  it("a disabled investor's 13D/13G are not polled", async () => {
    const db = setup();
    db.prepare("UPDATE investor SET enabled = 0").run();
    const { client } = testClient();
    await poll(db, client);
    expect(db.prepare("SELECT count(*) FROM stake_filing").pluck().get()).toBe(0);
  });
});
