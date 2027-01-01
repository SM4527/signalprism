import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openDb } from "@/lib/db";
import { readInvestorSeed, seedInvestors } from "@/lib/investors/seed";
import { deliverPending } from "@/lib/notify/deliver";
import { seedSample, seedSampleInvestorFilings, seedSampleStakeFilings } from "@/lib/seed-sample";
import { storeTickerMap } from "@/lib/sec/ticker-map";
import { seedDefaults } from "@/lib/signals/rules";

const TODAY = "2026-12-10";
const NOON = new Date(`${TODAY}T17:00:00Z`);

async function sampleDb() {
  const db = openDb(":memory:");
  seedDefaults(db);
  storeTickerMap(db, readFileSync(join(process.cwd(), "tests", "fixtures", "sample", "company_tickers.json"), "utf8"), NOON);
  seedInvestors(db, readInvestorSeed(), NOON);
  seedSample(db, TODAY);
  await seedSampleInvestorFilings(db, TODAY);
  return db;
}

describe("the sample stack's 13D/13G", () => {
  it("stores the manifest's filings: ten stake filings, the malformed one as a parse error, the legacy one as a link", async () => {
    const db = await sampleDb();
    expect(seedSampleStakeFilings(db, TODAY)).toBe(11);
    expect(db.prepare("SELECT count(*) FROM stake_filing").pluck().get()).toBe(10);
    expect(db.prepare("SELECT count(*) FROM stake_filing WHERE is_legacy = 1").pluck().get()).toBe(1);
    expect(db.prepare("SELECT error FROM filer_parse_error WHERE accession_no = '9999999999-26-000207'").pluck().get()).toBe("malformed_xml");
    expect(db.prepare("SELECT count(*) FROM stake_filing WHERE historical = 0").pluck().get()).toBe(4);
    expect(db.prepare("SELECT count(*) FROM company WHERE active = 1 AND in_followed = 1").pluck().get()).toBe(0);
  });

  it("is idempotent", async () => {
    const db = await sampleDb();
    seedSampleStakeFilings(db, TODAY);
    expect(seedSampleStakeFilings(db, TODAY)).toBe(0);
    expect(db.prepare("SELECT count(*) FROM stake_filing").pluck().get()).toBe(10);
  });

  it("exactly four are live: the new 13D and the below-5% 13D/A push, the +0.3 pp 13D/A and the 13G/A are digest entries", async () => {
    const db = await sampleDb();
    const before = db.prepare("SELECT count(*) FROM notification_log").pluck().get() as number;
    seedSampleStakeFilings(db, TODAY);
    const rows = db.prepare("SELECT dedup_key, priority, digest, payload_json FROM notification_log WHERE kind = 'stake' ORDER BY id").all() as { dedup_key: string; priority: number; digest: number; payload_json: string }[];
    expect(rows.map((r) => [r.dedup_key, r.priority, r.digest, JSON.parse(r.payload_json).title])).toEqual([
      ["inv:stake:9999999999-26-000208", 1, 0, "Sample Activist LP (synthetic) · new 13D · Brightwater Analytics Inc · 9.8%"],
      ["inv:stake:9999999999-26-000209", 0, 1, "Sample Activist LP (synthetic) · 13G/A · Echo Lantern Media Inc · 5.5% → 6.1%"],
      ["inv:stake:9999999999-26-000210", 0, 1, "Sample Activist LP (synthetic) · 13D/A · Delta Fern Logistics Inc · 8% → 8.3%"],
      ["inv:stake:9999999999-26-000211", 0, 0, "Sample Activist LP (synthetic) · 13D/A · Cedar Ridge Foods Corp · exit, now below 5% (8% → 4.1%)"],
    ]);
    expect(db.prepare("SELECT count(*) FROM notification_log").pluck().get()).toBe(before + 4);
  });

  it("the stake chains: +2 pp is historical (no alert), prev % comes from the earlier filing", async () => {
    const db = await sampleDb();
    seedSampleStakeFilings(db, TODAY);
    expect(db.prepare("SELECT accession_no, stake_pct, prev_stake_pct, historical FROM stake_filing WHERE issuer_cik = '0009700033' ORDER BY filed_at").all()).toEqual([
      { accession_no: "9999999999-26-000203", stake_pct: "6", prev_stake_pct: null, historical: 1 },
      { accession_no: "9999999999-26-000205", stake_pct: "8", prev_stake_pct: "6", historical: 1 },
      { accession_no: "9999999999-26-000210", stake_pct: "8.3", prev_stake_pct: "8", historical: 0 },
    ]);
    expect(db.prepare("SELECT cusip6, source FROM cusip_map ORDER BY cusip6").all()).toHaveLength(5);
  });

  it("the sample stack logs the would-be messages: two pushes and a digest of two entries (nothing is sent)", async () => {
    const db = await sampleDb();
    seedSampleStakeFilings(db, TODAY);
    const logged: string[] = [];
    const r = await deliverPending({ db, now: () => NOON, sender: null, logContent: (m) => logged.push(m) });
    expect(r.failed).toBe(0);
    const text = logged.join("\n");
    expect(text).toContain("new 13D · Brightwater Analytics Inc · 9.8%");
    expect(text).toContain("13D/A · Cedar Ridge Foods Corp · exit, now below 5% (8% → 4.1%)");
    expect(text).toMatch(/Delta Fern Logistics Inc · 8% → 8\.3%/);
    expect(text).toMatch(/Echo Lantern Media Inc · 5\.5% → 6\.1%/);
    expect(text).not.toContain("6% → 8%"); // the +2 pp 13D/A is historical
    expect(db.prepare("SELECT status, count(*) AS n FROM notification_log WHERE kind = 'stake' GROUP BY status").all()).toEqual([{ status: "logged", n: 4 }]);
  });

  // The digest is due after the first 08:00 ET following the rows' creation, so it must not depend on when the sample starts.
  it.each([
    ["00:30Z, 19:30 ET the evening before (after 19:00 ET)", "2026-12-10T00:30:00Z"],
    ["04:00Z, 23:00 ET the evening before (after 19:00 ET)", "2026-12-10T04:00:00Z"],
    ["10:00Z, 05:00 ET (before 08:00 ET)", "2026-12-10T10:00:00Z"],
    ["12:59Z, 07:59 ET (before 08:00 ET)", "2026-12-10T12:59:00Z"],
    ["23:30Z, 18:30 ET (after the digest time)", "2026-12-10T23:30:00Z"],
  ])("the sample logs the digest of two alerts at startup %s", async (_label, at) => {
    const db = await sampleDb();
    seedSampleStakeFilings(db, TODAY);
    const logged: string[] = [];
    await deliverPending({ db, now: () => new Date(at), sender: null, logContent: (m) => logged.push(m) });
    expect(logged.filter((m) => m.includes("SignalPrism digest · 2 alerts"))).toHaveLength(1);
    expect(db.prepare("SELECT count(*) FROM notification_log WHERE kind = 'stake' AND status = 'held'").pluck().get()).toBe(0);
    expect(db.prepare("SELECT count(*) FROM notification_log WHERE kind = 'stake' AND digested_in IS NOT NULL").pluck().get()).toBe(2);
  });
});
