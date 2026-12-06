import Database from "better-sqlite3";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { migrate } from "@/lib/db";
import { FACTS_MAX_AGE_MS, ensureFacts, errorClass, loadFacts } from "@/lib/enrich/facts-cache";
import { FixtureFactsSource, NoFactsError, SecFactsSource } from "@/lib/enrich/facts-source";
import { countPriceCall, priceCallsInHour, priceCallsOnEtDay } from "@/lib/enrich/price-calls";
import { computeTtmEps } from "@/lib/enrich/fundamentals";
import { PriceProviderError } from "@/lib/enrich/price-provider";
import { companyFactsUrl, fetchCompanyFacts } from "@/lib/sec/companyfacts";
import { latestPeriodic } from "@/lib/sec/submissions";
import { FakeSec, testClient } from "../poll/fake-sec";
import { toRawCompanyFacts } from "./raw";
import { loadFacts as fixture } from "./facts";

const fake = new FakeSec();
beforeAll(() => fake.start());
afterAll(() => fake.stop());

const ACME = "0009000001";
const NOW = new Date("2026-12-03T15:00:00Z");

let db: Database.Database;
beforeEach(() => {
  fake.rules = [];
  fake.requests = [];
  fake.bodies.clear();
  db = new Database(":memory:");
  migrate(db);
});

const source = () => new SecFactsSource(testClient().client, fake.url);

describe("fetchCompanyFacts", () => {
  it("asks SEC for the zero-padded CIK with the User-Agent and returns trimmed facts", async () => {
    const { client } = testClient("SignalPrismTest agent@example.invalid");
    const facts = await fetchCompanyFacts(client, fake.url, "9000001");
    expect(fake.requests).toHaveLength(1);
    expect(fake.requests[0]).toEqual({ path: "/api/xbrl/companyfacts/CIK0009000001.json", userAgent: "SignalPrismTest agent@example.invalid" });
    expect(companyFactsUrl("https://data.sec.gov", "9000001")).toBe("https://data.sec.gov/api/xbrl/companyfacts/CIK0009000001.json");
    expect(facts.cik).toBe(ACME);
    expect(Object.keys(facts.tags)).toContain("us-gaap:EarningsPerShareDiluted");
    expect(facts.tags["us-gaap:EarningsPerShareDiluted"].every((f) => typeof f.val === "string")).toBe(true);
  });

  it("goes through the client's backoff: a 429 is retried", async () => {
    fake.rules = [{ match: "companyfacts", status: 429, times: 1, headers: { "retry-after": "1" } }];
    const { waits, client } = testClient();
    await fetchCompanyFacts(client, fake.url, ACME);
    expect(waits).toEqual([1000]);
    expect(fake.requests).toHaveLength(2);
  });

  it("a malformed body throws", async () => {
    fake.bodies.set("/api/xbrl/companyfacts/CIK0009000001.json", "{not json");
    await expect(fetchCompanyFacts(testClient().client, fake.url, ACME)).rejects.toThrow();
    fake.bodies.set("/api/xbrl/companyfacts/CIK0009000001.json", JSON.stringify({ cik: 1 }));
    await expect(fetchCompanyFacts(testClient().client, fake.url, ACME)).rejects.toThrow();
  });
});

describe("ensureFacts", () => {
  it("fetches once when there is no cache, then a cache hit makes zero SEC requests", async () => {
    const src = source();
    expect(await ensureFacts(db, src, ACME, NOW, null)).toEqual({ refreshed: true, error: null });
    expect(fake.requests).toHaveLength(1);
    expect(await ensureFacts(db, src, ACME, NOW, null)).toEqual({ refreshed: false, error: null });
    expect(fake.requests).toHaveLength(1);
    expect(loadFacts(db, ACME)?.cik).toBe(ACME);
  });

  it("stores the trimmed tags, not the document", async () => {
    await ensureFacts(db, source(), ACME, NOW, "0009000001-26-000010");
    const row = db.prepare("SELECT facts_json, last_periodic_accession AS acc FROM company_facts_cache").get() as { facts_json: string; acc: string };
    expect(row.acc).toBe("0009000001-26-000010");
    expect(row.facts_json.length).toBeLessThan(20_000);
    expect(JSON.parse(row.facts_json)).not.toHaveProperty("facts");
  });

  it("refreshes only when the newest periodic filing changed", async () => {
    const src = source();
    await ensureFacts(db, src, ACME, NOW, "A-1");
    await ensureFacts(db, src, ACME, NOW, "A-1"); // same filing: nothing
    expect(fake.requests).toHaveLength(1);
    await ensureFacts(db, src, ACME, NOW, "A-2"); // a new 10-Q
    expect(fake.requests).toHaveLength(2);
    expect(db.prepare("SELECT last_periodic_accession FROM company_facts_cache").pluck().get()).toBe("A-2");
    await ensureFacts(db, src, ACME, NOW, null); // unknown: age decides
    expect(fake.requests).toHaveLength(2);
  });

  it("refreshes a cache older than 30 days, not one of 29", async () => {
    const src = source();
    await ensureFacts(db, src, ACME, NOW, null);
    const later = (ms: number) => new Date(NOW.getTime() + ms);
    await ensureFacts(db, src, ACME, later(FACTS_MAX_AGE_MS - 86_400_000), null);
    expect(fake.requests).toHaveLength(1);
    await ensureFacts(db, src, ACME, later(FACTS_MAX_AGE_MS + 1000), null);
    expect(fake.requests).toHaveLength(2);
  });

  it("a failed refresh keeps the old cache and reports it; without a cache it throws", async () => {
    const src = source();
    fake.rules = [{ match: "CIK0000000500", status: 500, times: 9 }];
    await expect(ensureFacts(db, src, "0000000500", NOW, null)).rejects.toThrow();
    fake.rules = [];
    await ensureFacts(db, src, ACME, NOW, "A-1");
    fake.rules = [{ match: "companyfacts", status: 500, times: 9 }];
    const r = await ensureFacts(db, src, ACME, NOW, "A-2");
    expect(r).toEqual({ refreshed: false, error: "SecHttpError:500" });
    expect(loadFacts(db, ACME)).not.toBeNull();
    expect(db.prepare("SELECT last_periodic_accession FROM company_facts_cache").pluck().get()).toBe("A-1");
  });
});

describe("latestPeriodic", () => {
  const body = (rows: [string, string, string][]) =>
    JSON.stringify({
      filings: { recent: { accessionNumber: rows.map((r) => r[0]), filingDate: rows.map((r) => r[1]), form: rows.map((r) => r[2]), primaryDocument: rows.map(() => "x.xml") } },
    });

  it("is the newest 10-Q, 10-K or amendment, ignoring forms 4 and 8-K", () => {
    expect(latestPeriodic(body([["F4", "2026-11-20", "4"], ["Q3", "2026-11-05", "10-Q"], ["K", "2026-02-20", "10-K"], ["8K", "2026-11-25", "8-K"]]))).toBe("Q3");
    expect(latestPeriodic(body([["Q3", "2026-11-05", "10-Q"], ["KA", "2026-11-10", "10-K/A"]]))).toBe("KA");
  });

  it("is null when there is none", () => {
    expect(latestPeriodic(body([["F4", "2026-11-20", "4"]]))).toBeNull();
  });
});

describe("sources and helpers", () => {
  it("FixtureFactsSource serves fixtures by CIK, never touching the network, and fails on an unknown one", async () => {
    const src = new FixtureFactsSource();
    expect((await src.get("9000001")).entityName).toMatch(/Acme/);
    expect((await src.get("0000789019")).entityName).toMatch(/MICROSOFT/i);
    await expect(src.get("0000000001")).rejects.toBeInstanceOf(NoFactsError);
    expect(fake.requests).toHaveLength(0);
  });

  it("the CAT and GSBD fixtures are served by CIK and give a TTM EPS", async () => {
    const src = new FixtureFactsSource();
    for (const cik of ["0000018230", "0001572694"]) {
      const f = await src.get(cik);
      expect(computeTtmEps(f, "2026-12-03")).toMatchObject({ reason: null, derivedQ4: true });
    }
  });

  it("the raw shape served by the fake round-trips through the trim", () => {
    const t = fixture("synthetic_missing_q4");
    expect(JSON.parse(toRawCompanyFacts(t)).facts["us-gaap"].EarningsPerShareDiluted.units["USD/shares"]).toHaveLength(6);
  });

  it("errorClass names the error without its message", () => {
    expect(errorClass(new PriceProviderError("rate_limited", "secret detail"))).toBe("PriceProviderError:rate_limited");
    expect(errorClass(new SyntaxError("Unexpected token"))).toBe("SyntaxError");
  });
});

describe("price_call_hourly", () => {
  it("counts per UTC hour and provider; status sums an Eastern day", () => {
    countPriceCall(db, "tiingo", new Date("2026-12-03T14:10:00Z"));
    countPriceCall(db, "tiingo", new Date("2026-12-03T14:50:00Z"));
    countPriceCall(db, "tiingo", new Date("2026-12-03T15:05:00Z"));
    countPriceCall(db, "other", new Date("2026-12-03T14:05:00Z"));
    expect(priceCallsInHour(db, "tiingo", new Date("2026-12-03T14:59:00Z"))).toBe(2);
    expect(priceCallsInHour(db, "tiingo", new Date("2026-12-03T16:00:00Z"))).toBe(0);
    expect(priceCallsOnEtDay(db, "2026-12-03", "tiingo")).toBe(3);
    expect(priceCallsOnEtDay(db, "2026-12-03")).toBe(4);
  });

  it("an ET day is not a UTC day: 02:00Z on the 4th is still the 3rd in New York", () => {
    countPriceCall(db, "tiingo", new Date("2026-12-04T02:30:00Z"));
    countPriceCall(db, "tiingo", new Date("2026-12-04T06:30:00Z")); // 01:30 ET on the 4th
    expect(priceCallsOnEtDay(db, "2026-12-03", "tiingo")).toBe(1);
    expect(priceCallsOnEtDay(db, "2026-12-04", "tiingo")).toBe(1);
  });
});

describe("migration 0012", () => {
  it("adds the cursor column and the hourly table, and applies on a fresh database", () => {
    const cols = db.prepare("PRAGMA table_info(company_cursor)").all() as { name: string }[];
    expect(cols.map((c) => c.name)).toContain("latest_periodic_accession");
    countPriceCall(db, "p", NOW);
    expect(() => db.prepare("INSERT INTO price_call_hourly VALUES (?, 'p', 1)").run(NOW.toISOString().slice(0, 13))).toThrow(/UNIQUE|PRIMARY/);
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'enrichment_status'").get()).toBeTruthy();
  });
});

describe("errorClass survives a minified build", () => {
  it("uses the error's own name, not the constructor's, so renamed or anonymous classes keep their class", async () => {
    const { SecHttpError, SecPaused } = await import("@/lib/sec/client");
    const { NoFactsError } = await import("@/lib/enrich/facts-source");
    const u = class extends PriceProviderError {}; // what a minifier leaves: a one-letter or empty constructor name
    Object.defineProperty(u, "name", { value: "u" });
    const anonymous = class extends SecPaused {};
    Object.defineProperty(anonymous, "name", { value: "" });
    expect(errorClass(new u("not_found", "x"))).toBe("PriceProviderError:not_found");
    expect(errorClass(new anonymous(0))).toBe("SecPaused");
    expect(errorClass(new SecHttpError(503))).toBe("SecHttpError:503");
    expect(errorClass(new NoFactsError("1"))).toBe("NoFactsError");
    expect(errorClass(new u("rate_limited", "x"))).not.toMatch(/::|^u|:u$/);
  });
});
