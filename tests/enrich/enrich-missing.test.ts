import type Database from "better-sqlite3";
import { execFile } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { openDb } from "@/lib/db";
import { formatPlan, formatReport, planEnrichMissing, runEnrichMissing } from "@/lib/enrich/enrich-missing";
import { SecFactsSource } from "@/lib/enrich/facts-source";
import { Enricher } from "@/lib/enrich/service";
import { loadEnrichment } from "@/lib/enrich/store";
import { TiingoPriceProvider } from "@/lib/enrich/tiingo-price-provider";
import { ingestFiling } from "@/lib/ingest";
import { RateLimiter } from "@/lib/sec/limiter";
import { seedDefaults } from "@/lib/signals/rules";
import { upsertCompany } from "@/lib/store/companies";
import { FakeSec, testClient } from "../poll/fake-sec";
import { fixtureXml } from "../sec/fixtures";
import { FakeTiingo, row } from "./fake-tiingo";

const sec = new FakeSec();
const tiingo = new FakeTiingo();
beforeAll(async () => {
  await Promise.all([sec.start(), tiingo.start()]);
});
afterAll(async () => {
  await Promise.all([sec.stop(), tiingo.stop()]);
});

const KEY = "tk-SECRET-0123456789";
const NOW = new Date("2026-11-06T15:00:00Z");
const ACME = "0009000001";
const FALCON = "0009000006";

/** Daily rows from 2026-01-01 to 2026-11-05, so a ticker's cache reaches the last trading day. */
function history() {
  const rows = [];
  for (let d = new Date("2026-01-01T00:00:00Z"); d <= new Date("2026-11-05T00:00:00Z"); d = new Date(d.getTime() + 86_400_000)) {
    rows.push(row(d.toISOString().slice(0, 10), 10 + (rows.length % 7) / 10));
  }
  return rows;
}

let db: Database.Database;
let client: ReturnType<typeof testClient>["client"];
beforeEach(() => {
  sec.rules = [];
  sec.requests = [];
  sec.bodies.clear();
  tiingo.seen = [];
  tiingo.script = [];
  tiingo.rows = history();
  db = openDb(":memory:");
  seedDefaults(db);
  upsertCompany(db, { cik: ACME, ticker: "ACMR", name: "Acme Robotics Corp", source: "in_manual" }, "2026-11-01");
  upsertCompany(db, { cik: FALCON, ticker: "FLCN", name: "Falconridge Logistics Inc", source: "in_manual" }, "2026-11-01");
  client = testClient().client;
});

const enricher = (priceWindowDays?: number) =>
  new Enricher({
    db,
    facts: new SecFactsSource(client, sec.url),
    price: new TiingoPriceProvider({ key: KEY, db, baseUrl: tiingo.url, limiter: new RateLimiter(1000), now: () => NOW, sleep: async () => undefined, warn: () => undefined }),
    timeoutMs: 5000,
    pollBudgetMs: 30_000,
    priceWindowDays,
    log: () => undefined,
  });

/** Signals ingested the way an older database has them: no enricher, so no enrichment rows. */
function seed(...items: [file: string, accession: string, filedAt: string, cik: string][]) {
  for (const [file, accession, filedAt, cik] of items) ingestFiling(db, { accession, issuerCik: cik, filedAt, xml: fixtureXml(file) }, { now: NOW });
}
const ids = () => db.prepare("SELECT s.id FROM signal s JOIN filing f ON f.id = s.filing_id ORDER BY f.filed_at DESC, s.id DESC").pluck().all() as number[];
const rows = () => db.prepare("SELECT count(*) FROM enrichment").pluck().get() as number;
const tiingoCalls = () => tiingo.seen.length;
const factsCalls = () => sec.paths("companyfacts").length;

const TWO_ISSUERS: Parameters<typeof seed> = [
  ["synthetic_ceo_multi_p.xml", "M-1", "2026-11-05", ACME],
  ["synthetic_amendment_original.xml", "M-2", "2026-11-06", FALCON],
];

describe("--dry-run", () => {
  it("lists what a run would do and the estimated requests, sending and writing nothing", () => {
    seed(...TWO_ISSUERS, ["synthetic_cluster_director.xml", "M-3", "2026-11-05", ACME]);
    const e = enricher();
    const plan = planEnrichMissing(db, e, NOW, 25);
    expect(plan.lines).toHaveLength(3);
    // Newest first; the second ACME signal shares its issuer's requests with the first.
    expect(plan.lines.map((l) => l.ticker)).toEqual(["FLCN", "ACMR", "ACMR"]);
    expect(plan.secCalls).toBe(2);
    expect(plan.priceCalls).toBe(2);
    expect(plan.priceProvider).toBe("tiingo");
    expect(plan.priceHourlyLeft).toBe(50);
    const text = formatPlan(plan, 3).join("\n");
    expect(text).toContain("estimated SEC requests: 2");
    expect(text).toContain("estimated price requests (tiingo): 2");
    expect(text).not.toContain(KEY);
    expect(sec.requests).toHaveLength(0);
    expect(tiingoCalls()).toBe(0);
    expect(rows()).toBe(0);
  });

  it("counts only what is not cached, and nothing for signals outside the price window", async () => {
    seed(...TWO_ISSUERS);
    await runEnrichMissing(db, enricher(), NOW, 25, () => undefined);
    seed(["synthetic_cluster_director.xml", "M-3", "2026-11-05", ACME]);
    const plan = planEnrichMissing(db, enricher(), NOW, 25);
    expect(plan.lines).toHaveLength(1);
    expect(plan.secCalls).toBe(0); // companyfacts cached
    expect(plan.priceCalls).toBe(0); // bars cached for today

    const old = planEnrichMissing(db, enricher(0), NOW, 25);
    expect(old.lines[0]).toMatchObject({ withPrice: false, priceCall: false, priceNote: "outside the price window" });
  });

  it("warns when more price requests are planned than the hour allows", () => {
    seed(...TWO_ISSUERS);
    db.prepare("INSERT INTO price_call_hourly (hour_utc, provider, calls) VALUES (?, 'tiingo', 49)").run(NOW.toISOString().slice(0, 13));
    const plan = planEnrichMissing(db, enricher(), NOW, 25);
    expect(plan.priceHourlyLeft).toBe(1);
    expect(formatPlan(plan, 2).join("\n")).toContain("only 1 price request(s) are left this UTC hour");
  });
});

describe("a real run", () => {
  it("enriches the signals without a row from the fake SEC and fake Tiingo, then has nothing left to do", async () => {
    seed(...TWO_ISSUERS);
    const lines: string[] = [];
    const report = await runEnrichMissing(db, enricher(), NOW, 25, (l) => lines.push(l));
    expect(report).toMatchObject({ considered: 2, enriched: 2, skipped: 0, pausedUntil: null });
    expect(report.statuses).toEqual({ ok: 2 });
    expect(rows()).toBe(2);
    for (const id of ids()) expect(loadEnrichment(db, id)).toMatchObject({ status: "ok", priceSource: "tiingo" });
    expect(factsCalls()).toBe(2);
    expect(tiingoCalls()).toBe(2);
    expect(tiingo.seen.every((s) => s.authorization === `Token ${KEY}` && !s.url.includes(KEY))).toBe(true);
    expect(sec.requests.every((r) => r.userAgent === "SignalPrismTest test@example.invalid")).toBe(true);
    expect(lines.join("\n")).not.toContain(KEY);
    expect(formatReport(report)[0]).toBe("enriched 2 of 2 (2 ok)");

    const again = await runEnrichMissing(db, enricher(), NOW, 25, () => undefined);
    expect(again.considered).toBe(0);
    expect(factsCalls()).toBe(2);
    expect(tiingoCalls()).toBe(2);
  });

  it("--limit N takes the newest N and leaves the rest for the next run", async () => {
    seed(...TWO_ISSUERS);
    const [newest, older] = ids();
    const report = await runEnrichMissing(db, enricher(), NOW, 1, () => undefined);
    expect(report.enriched).toBe(1);
    expect(loadEnrichment(db, newest)).not.toBeNull();
    expect(loadEnrichment(db, older)).toBeNull();
    expect((await runEnrichMissing(db, enricher(), NOW, 1, () => undefined)).enriched).toBe(1);
    expect(rows()).toBe(2);
  });

  it("a signal outside the price window is enriched from fundamentals alone, with no price request", async () => {
    seed(["synthetic_ceo_multi_p.xml", "M-1", "2026-09-01", ACME]);
    await runEnrichMissing(db, enricher(7), NOW, 25, () => undefined);
    expect(tiingoCalls()).toBe(0);
    const e = loadEnrichment(db, ids()[0])!;
    expect(e).toMatchObject({ status: "ok", close: null });
    expect(e.reasons.halves.price).toBe("backfill_no_price");
    expect(e.epsTtm).not.toBeNull();
  });

  it("a failed fetch starts the cool-down: the issuer's other signals are left without a row to retry later", async () => {
    seed(
      ["synthetic_ceo_multi_p.xml", "M-1", "2026-11-06", ACME],
      ["synthetic_amendment_original.xml", "M-2", "2026-11-05", FALCON],
      ["synthetic_cluster_director.xml", "M-3", "2026-11-04", ACME],
    );
    tiingo.script = [{ status: 404, body: { detail: "Not found." } }];
    const report = await runEnrichMissing(db, enricher(), NOW, 25, () => undefined);
    // The newest ACME signal fails its price fetch (partial), FLCN is fine, the older ACME signal is skipped.
    expect(report).toMatchObject({ considered: 3, enriched: 2, skipped: 1 });
    expect(report.statuses).toEqual({ ok: 1, partial: 1 });
    expect(rows()).toBe(2);
    expect(tiingoCalls()).toBe(2);
    expect(formatReport(report)[0]).toContain("1 skipped after a recent failure");
    // A later process has no cool-down in memory and fills the gap.
    const next = await runEnrichMissing(db, enricher(), NOW, 25, () => undefined);
    expect(next.enriched).toBe(1);
    expect(rows()).toBe(3);
  });

  it("stops when SEC says to pause, saving nothing for that signal, and refuses while a pause is recorded", async () => {
    seed(...TWO_ISSUERS);
    sec.rules = [{ match: "companyfacts", status: 403, times: 99 }];
    // Two 403s already seen by this client: the next one is the third in a row.
    for (let i = 0; i < 2; i++) await client.get(`${sec.url}/api/xbrl/companyfacts/CIK${ACME}.json`).catch(() => undefined);
    const report = await runEnrichMissing(db, enricher(), NOW, 25, () => undefined);
    expect(report.pausedUntil).not.toBeNull();
    expect(report.enriched).toBe(0);
    expect(rows()).toBe(0);
    expect(formatReport(report).join("\n")).toContain("SEC asked us to stop");

    db.prepare("INSERT INTO poll_run (started_at, finished_at, backoff_until) VALUES (?, ?, ?)").run("2026-11-06T14:00:00Z", "2026-11-06T14:01:00Z", "2026-11-06T16:00:00Z");
    await expect(runEnrichMissing(db, enricher(), NOW, 25, () => undefined)).rejects.toThrow(/paused until/);
    expect(formatPlan(planEnrichMissing(db, enricher(), NOW, 25), 2).join("\n")).toContain("a real run would refuse to start");
  });
});

describe("scripts/enrich-missing.ts", () => {
  // Async: the fake SEC server lives in this process, so a blocking spawn would starve it.
  const run = (args: string[], env: Record<string, string>) =>
    new Promise<{ status: number; stdout: string; stderr: string }>((ok) => {
      execFile(
        "node",
        ["--disable-warning=MODULE_TYPELESS_PACKAGE_JSON", "scripts/enrich-missing.ts", ...args],
        { cwd: process.cwd(), env: { PATH: process.env.PATH, NODE_ENV: "test", ...env }, timeout: 60_000, encoding: "utf8" },
        (err, stdout, stderr) => ok({ status: err ? (typeof err.code === "number" ? err.code : 1) : 0, stdout, stderr }),
      );
    });

  it("runs under plain node (no path aliases), dry-run then real, against the fake SEC", async () => {
    const dir = mkdtempSync(join(tmpdir(), "sp-em-"));
    try {
      const path = join(dir, "db.sqlite");
      const file = openDb(path);
      seedDefaults(file);
      upsertCompany(file, { cik: ACME, ticker: "ACMR", name: "Acme Robotics Corp", source: "in_manual" }, "2026-11-01");
      ingestFiling(file, { accession: "S-1", issuerCik: ACME, filedAt: "2026-11-05", xml: fixtureXml("synthetic_ceo_multi_p.xml") }, { now: NOW });
      file.close();
      const env = { DATA_MODE: "live", DB_PATH: path, SEC_USER_AGENT: "SignalPrismTest test@example.invalid", SEC_DATA_URL: sec.url, PRICE_PROVIDER: "none" };

      const dry = await run(["--dry-run"], env);
      expect(dry.status, dry.stderr).toBe(0);
      expect(dry.stdout).toContain("1 signal(s) without enrichment");
      expect(dry.stdout).toContain("estimated SEC requests: 1");
      expect(sec.requests).toHaveLength(0);

      const real = await run(["--limit", "5"], env);
      expect(real.status, real.stderr).toBe(0);
      expect(real.stdout).toContain("enriched 1 of 1");
      expect(sec.paths("companyfacts")).toHaveLength(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("rejects bad arguments before touching anything", async () => {
    for (const args of [["--limit", "0"], ["--limit", "x"], ["--wat"]]) {
      const r = await run(args, { DATA_MODE: "mock", DB_PATH: ":memory:" });
      expect(r.status).toBe(2);
      expect(r.stderr).toContain("Usage");
    }
  }, 60_000);
});
