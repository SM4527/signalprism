import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { loadConfig } from "@/lib/config";
import { openDb } from "@/lib/db";
import { SecFactsSource } from "@/lib/enrich/facts-source";
import { ensureFacts } from "@/lib/enrich/facts-cache";
import { D } from "@/lib/enrich/metric";
import { ensureBars } from "@/lib/enrich/price-cache";
import { PriceProviderError } from "@/lib/enrich/price-provider";
import { Enricher } from "@/lib/enrich/service";
import { loadEnrichment } from "@/lib/enrich/store";
import { ingestFiling } from "@/lib/ingest";
import { deliverPending } from "@/lib/notify/deliver";
import { pollAll } from "@/lib/poll/poll-all";
import { seedDefaults } from "@/lib/signals/rules";
import { upsertCompany } from "@/lib/store/companies";
import { FakeSec, testClient } from "../poll/fake-sec";
import { fixtureXml } from "../sec/fixtures";
import { TestPrices, deferred } from "./fake-prices";

const fake = new FakeSec();
beforeAll(() => fake.start());
afterAll(() => fake.stop());
beforeEach(() => {
  fake.rules = [];
  fake.requests = [];
  fake.bodies.clear();
});

const ACME = "0009000001";
const FALCON = "0009000006";
/** A Friday morning ET. Filed 2026-11-06 with trades on 11-02 and 11-04: on time, so the default rule alerts. */
const NOW = new Date("2026-11-06T15:00:00Z");
const FRESH = "2026-11-06";

interface Opts {
  prices?: TestPrices | null;
  timeoutMs?: number;
  budgetMs?: number;
  windowDays?: number;
  clock?: () => number;
}

function setup(o: Opts = {}) {
  const db = openDb(":memory:");
  seedDefaults(db);
  upsertCompany(db, { cik: ACME, ticker: "ACMR", name: "Acme Robotics Corp", source: "in_manual" }, "2026-11-01");
  upsertCompany(db, { cik: FALCON, ticker: "FLCN", name: "Falconridge Logistics Inc", source: "in_manual" }, "2026-11-01");
  const prices = o.prices === undefined ? new TestPrices() : o.prices;
  const { client } = testClient();
  const enricher = new Enricher({
    db,
    facts: new SecFactsSource(client, fake.url),
    price: prices,
    timeoutMs: o.timeoutMs ?? 5000,
    pollBudgetMs: o.budgetMs ?? 30_000,
    priceWindowDays: o.windowDays,
    clock: o.clock,
    log: () => undefined,
  });
  return { db, prices, enricher, client };
}
type Ctx = ReturnType<typeof setup>;

/** Prepare (await the prefetch) then ingest, the way the poller does. */
async function ingest(c: Ctx, file: string, accession: string, filedAt: string, cik = ACME, now = NOW) {
  const xml = fixtureXml(file);
  const enrich = await c.enricher.prepare({ filedAt, xml, now });
  return ingestFiling(c.db, { accession, issuerCik: cik, filedAt, xml }, { now, enrich });
}

const row = (c: Ctx, signalId: number) => loadEnrichment(c.db, signalId)!;
const alerts = (c: Ctx) => c.db.prepare("SELECT count(*) FROM notification_log WHERE kind = 'signal'").pluck().get() as number;
const payload = (c: Ctx) => JSON.parse(c.db.prepare("SELECT payload_json FROM notification_log WHERE kind = 'signal' ORDER BY id").pluck().get() as string);

describe("both halves", () => {
  it("fill an ok enrichment: valuation from the facts cache and the price bars", async () => {
    const c = setup();
    const r = await ingest(c, "synthetic_ceo_multi_p.xml", "T-1", FRESH);
    const e = row(c, r.signalIds[0]);
    expect(e.status).toBe("ok");
    expect(e.ticker).toBe("ACMR");
    expect(e.priceSource).toBe("fake");
    expect(e.reasons.halves).toEqual({ fundamentals: "ok", price: "ok" });
    // ACMR (sample fixture): Q4 2025 = FY 0.74 − 9M 0.56 = 0.18 (derived), then 0.19, 0.21, 0.21.
    expect(e.epsTtm).toBe("0.79");
    expect(e.epsQ4Derived).toBe(true);
    expect(e.epsBasis).toBe("diluted");
    expect(e.fundamentalsPeriodEnd).toBe("2026-09-30");
    expect(new D(e.peTtm!).toFixed(2)).toBe(new D(e.close!).div("0.79").toFixed(2));
    expect(e.pb).not.toBeNull();
    expect(e.dma200).not.toBeNull();
    expect(e.pos52w).not.toBeNull();
    expect(e.closeDate! <= "2026-11-06").toBe(true);
    expect(e.error).toBeNull();
  });

  it("one failing never fails the other: price down gives partial with the fundamentals stored", async () => {
    const prices = new TestPrices();
    prices.fail = new PriceProviderError("rate_limited", "429 secret detail");
    const c = setup({ prices });
    const r = await ingest(c, "synthetic_ceo_multi_p.xml", "T-1", FRESH);
    const e = row(c, r.signalIds[0]);
    expect(e.status).toBe("partial");
    expect(e.epsTtm).toBe("0.79");
    expect(e.peAtInsiderPrice).not.toBeNull();
    expect(e.close).toBeNull();
    expect(e.reasons.halves).toEqual({ fundamentals: "ok", price: "price_unavailable" });
    expect(e.reasons.fields.close).toBe("price_unavailable");
    expect(e.reasons.fields.pe_ttm).toBe("price_unavailable");
    expect(e.error).toBe("price:PriceProviderError:rate_limited");
    expect(alerts(c)).toBe(1); // the push is not held back
  });

  it("companyfacts down gives partial with the price half stored", async () => {
    fake.rules = [{ match: "companyfacts", status: 500, times: 99 }];
    const c = setup();
    const r = await ingest(c, "synthetic_ceo_multi_p.xml", "T-1", FRESH);
    const e = row(c, r.signalIds[0]);
    expect(e.status).toBe("partial");
    expect(e.close).not.toBeNull();
    expect(e.dma200).not.toBeNull();
    expect(e.epsTtm).toBeNull();
    expect(e.reasons.halves).toEqual({ fundamentals: "facts_unavailable", price: "ok" });
    expect(e.error).toBe("facts:SecHttpError:500");
  });

  it("both down is failed, and the alert is still created", async () => {
    fake.rules = [{ match: "companyfacts", status: 500, times: 99 }];
    const prices = new TestPrices();
    prices.fail = new PriceProviderError("unavailable", "x");
    const c = setup({ prices });
    const r = await ingest(c, "synthetic_ceo_multi_p.xml", "T-1", FRESH);
    expect(row(c, r.signalIds[0]).status).toBe("failed");
    expect(alerts(c)).toBe(1);
  });

  it("a ticker with no mock prices (a real-company sample signal) is partial, with the reason stored", async () => {
    const c = setup();
    const r = await ingest(c, "synthetic_ceo_multi_p.xml", "T-1", FRESH);
    c.db.prepare("DELETE FROM price_bar").run();
    c.db.prepare("DELETE FROM price_fetch").run();
    // Same signal, price not found at the provider.
    const e = c.enricher.enrichSignal(r.signalIds[0], { asOf: NOW.toISOString(), outcome: { kind: "done", result: { facts: { state: "ok" }, price: { state: "error", error: "PriceProviderError:not_found" } } } });
    expect(e).toBe("partial");
    expect(row(c, r.signalIds[0]).error).toBe("price:PriceProviderError:not_found");
  });
});

describe("caches", () => {
  it("a second signal of the same ticker the same day makes zero provider calls and zero SEC calls", async () => {
    const c = setup();
    await ingest(c, "synthetic_ceo_multi_p.xml", "T-1", FRESH);
    const sec = fake.requests.length;
    expect(c.prices!.calls).toBe(1);
    const r = await ingest(c, "synthetic_p_mixed_codes.xml", "T-2", FRESH);
    expect(c.prices!.calls).toBe(1);
    expect(fake.requests.length).toBe(sec);
    expect(row(c, r.signalIds[0]).status).toBe("ok");
  });

  it("counts every provider request in price_call_hourly", async () => {
    const c = setup();
    await ingest(c, "synthetic_ceo_multi_p.xml", "T-1", FRESH);
    expect(c.db.prepare("SELECT sum(calls) FROM price_call_hourly WHERE provider = 'fake'").pluck().get()).toBe(1);
  });
});

describe("backfill rule", () => {
  it("the window is ENRICH_PRICE_WINDOW_DAYS, 7 by default", () => {
    expect(loadConfig({}).ENRICH_PRICE_WINDOW_DAYS).toBe(7);
    expect(loadConfig({ ENRICH_PRICE_WINDOW_DAYS: "400" }).ENRICH_PRICE_WINDOW_DAYS).toBe(400);
  });

  it("a wider window gives older signals the price half; a window of 0 only today's", async () => {
    const wide = setup({ windowDays: 30 });
    const r = await ingest(wide, "synthetic_ceo_multi_p.xml", "T-W", "2026-10-20");
    expect(row(wide, r.signalIds[0])).toMatchObject({ status: "ok" });
    expect(row(wide, r.signalIds[0]).close).not.toBeNull();
    const none = setup({ windowDays: 0 });
    const n = await ingest(none, "synthetic_ceo_multi_p.xml", "T-N", "2026-11-05");
    expect(row(none, n.signalIds[0]).close).toBeNull();
    expect(none.prices!.calls).toBe(0);
  });

  it("a signal filed 7 days before enrichment gets the price half, one filed 8 days before does not (default window)", async () => {
    const c = setup({ windowDays: 7 });
    const seven = await ingest(c, "synthetic_ceo_multi_p.xml", "T-7", "2026-10-30");
    expect(row(c, seven.signalIds[0]).close).not.toBeNull();
    const calls = c.prices!.calls;

    const d = setup({ windowDays: 7 });
    const eight = await ingest(d, "synthetic_ceo_multi_p.xml", "T-8", "2026-10-29");
    expect(d.prices!.calls).toBe(0);
    const e = row(d, eight.signalIds[0]);
    expect(calls).toBe(1);
    expect(e.close).toBeNull();
    expect(e.dma200).toBeNull();
    expect(e.peTtm).toBeNull();
    expect(e.pb).toBeNull();
    for (const f of ["close", "dma200", "pct_vs_dma", "high_52w", "low_52w", "pos_52w", "pe_ttm", "pb"]) {
      expect(e.reasons.fields[f]).toBe("backfill_no_price");
    }
    // Fundamentals and P/E at the insider's price are still there, and the row is complete as far as it applies.
    expect(e.epsTtm).toBe("0.79");
    expect(e.peAtInsiderPrice).not.toBeNull();
    expect(e.pb).toBeNull();
    expect(e.bvps).not.toBeNull();
    expect(e.status).toBe("ok");
    expect(e.reasons.halves.price).toBe("backfill_no_price");
  });
});

describe("4/A", () => {
  async function pair(c: Ctx, amendedAt: Date) {
    const original = await ingest(c, "synthetic_amendment_original.xml", "F-1", "2026-10-22", FALCON, new Date("2026-10-22T15:00:00Z"));
    const amended = await ingest(c, "synthetic_amendment_4a.xml", "F-2", "2026-10-26", FALCON, amendedAt);
    return { original: original.signalIds[0], amended: amended.signalIds[0] };
  }

  it("reuses the original's enrichment when it is under a day old: nothing is fetched or computed again", async () => {
    const c = setup();
    const a = new Date("2026-10-22T15:00:00Z");
    const first = await ingest(c, "synthetic_amendment_original.xml", "F-1", "2026-10-22", FALCON, a);
    const sec = fake.requests.length;
    const calls = c.prices!.calls;
    const second = await ingest(c, "synthetic_amendment_4a.xml", "F-2", "2026-10-26", FALCON, new Date(a.getTime() + 3_600_000));
    expect(second.signalIds[0]).not.toBe(first.signalIds[0]);
    const original = row(c, first.signalIds[0]);
    const amended = row(c, second.signalIds[0]);
    expect(amended.asOf).toBe(original.asOf);
    expect(amended).toEqual({ ...original, signalId: second.signalIds[0] });
    expect(fake.requests.length).toBe(sec);
    expect(c.prices!.calls).toBe(calls);
  });

  it("re-enriches when the original is a day old or more", async () => {
    const c = setup();
    const { original, amended } = await pair(c, new Date("2026-10-23T15:00:01Z"));
    expect(row(c, amended).asOf).toBe("2026-10-23T15:00:01.000Z");
    expect(row(c, amended).asOf).not.toBe(row(c, original).asOf);
  });
});

describe("timeout", () => {
  it("lets the alert go ahead, stores a timeout row, and completes it later without changing the queued push", async () => {
    const prices = new TestPrices();
    const gate = deferred();
    prices.gate = gate.promise;
    const c = setup({ prices, timeoutMs: 40 });
    const r = await ingest(c, "synthetic_ceo_multi_p.xml", "T-1", FRESH);
    const id = r.signalIds[0];

    expect(alerts(c)).toBe(1);
    const queued = payload(c);
    const early = row(c, id);
    expect(early.status).toBe("timeout");
    expect(early.reasons.halves.price).toBe("timeout");
    expect(early.epsTtm).toBe("0.79"); // the half that finished is already stored

    gate.open();
    await c.enricher.idle();
    const late = row(c, id);
    expect(late.status).toBe("ok");
    expect(late.close).not.toBeNull();
    expect(payload(c)).toEqual(queued); // nothing was rewritten at ingest
  });

  it("an immediate push stays without the line; a held push flushed after the late completion includes it", async () => {
    const prices = new TestPrices();
    const gate = deferred();
    prices.gate = gate.promise;
    const c = setup({ prices, timeoutMs: 40 });
    c.db.prepare("UPDATE notification_config SET quiet_start = '09:00', quiet_end = '11:00'").run(); // 10:00 ET is quiet
    const r = await ingest(c, "synthetic_ceo_multi_p.xml", "T-1", FRESH);
    expect(row(c, r.signalIds[0]).status).toBe("timeout");
    const stored = payload(c);

    // Quiet hours hold it; a flush that happens while the enrichment is still a timeout adds nothing.
    const logged: string[] = [];
    await deliverPending({ db: c.db, now: () => NOW, sender: null, logContent: (m) => logged.push(m) });
    expect(logged).toEqual([]);

    gate.open();
    await c.enricher.idle();
    await deliverPending({ db: c.db, now: () => new Date("2026-11-06T17:30:00Z"), sender: null, logContent: (m) => logged.push(m) });
    expect(logged).toHaveLength(1);
    const sent = payload(c);
    expect(sent.title).toBe(stored.title);
    expect(sent.url).toBe(stored.url);
    expect(sent.priority).toBe(stored.priority);
    expect(sent.body).not.toBe(stored.body);
    expect(sent.body.replace(/\n[^\n]*(200-DMA|52w)[^\n]*(?=\n|$)/, "")).toContain(stored.body.split("\n")[0]);
    expect(sent.body).toMatch(/P\/E \d/);
    expect(sent.body.split("\n").filter((l: string) => !stored.body.split("\n").includes(l))).toHaveLength(1);
  });

  it("an immediate flush while the enrichment is incomplete sends the stored push unchanged", async () => {
    const prices = new TestPrices();
    prices.gate = deferred().promise; // never opens
    const c = setup({ prices, timeoutMs: 20 });
    await ingest(c, "synthetic_ceo_multi_p.xml", "T-1", FRESH);
    const stored = payload(c);
    const logged: string[] = [];
    await deliverPending({ db: c.db, now: () => NOW, sender: null, logContent: (m) => logged.push(m) });
    expect(logged).toHaveLength(1);
    expect(payload(c)).toEqual(stored);
    expect(logged[0]).not.toMatch(/200-DMA|P\/E/);
  });
});

describe("poll budget", () => {
  it("once spent, later filings skip the wait, ingest with whatever is cached, and finish in the background", async () => {
    // Fake timers and a gate by hand: no wall-clock measurement, so load cannot change the outcome.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    try {
      const prices = new TestPrices();
      const gate = deferred();
      prices.gate = gate.promise; // every fetch hangs until released
      const c = setup({ prices, timeoutMs: 2000, budgetMs: 40 });
      const budget = { leftMs: 40 };
      const xml1 = fixtureXml("synthetic_ceo_multi_p.xml");
      const xml2 = fixtureXml("synthetic_amendment_original.xml");

      const firstP = c.enricher.prepare({ filedAt: FRESH, xml: xml1, now: NOW, budget });
      await vi.advanceTimersByTimeAsync(40);
      const first = await firstP;
      expect(budget.leftMs).toBeLessThanOrEqual(0);
      // The budget is spent: this resolves without any timer firing, while the fetch is still hung.
      const second = await c.enricher.prepare({ filedAt: FRESH, xml: xml2, now: NOW, budget });

      const a = ingestFiling(c.db, { accession: "B-1", issuerCik: ACME, filedAt: FRESH, xml: xml1 }, { now: NOW, enrich: first });
      const b = ingestFiling(c.db, { accession: "B-2", issuerCik: FALCON, filedAt: FRESH, xml: xml2 }, { now: NOW, enrich: second });
      expect(row(c, a.signalIds[0]).status).toBe("timeout");
      expect(row(c, b.signalIds[0]).status).toBe("timeout");

      gate.open();
      await c.enricher.idle();
      expect(row(c, a.signalIds[0]).status).toBe("ok");
      expect(row(c, b.signalIds[0]).status).toBe("ok");
    } finally {
      vi.useRealTimers();
    }
  });

  it("pollAll gives each poll a fresh budget", async () => {
    const c = setup({ budgetMs: 1234 });
    const seen: number[] = [];
    const spy = vi.spyOn(c.enricher, "prepare").mockImplementation(async (i) => {
      seen.push(i.budget!.leftMs);
      return undefined;
    });
    await pollAll(c.db, c.client, fake.urls, NOW, { enrich: c.enricher });
    await pollAll(c.db, c.client, fake.urls, NOW, { enrich: c.enricher });
    spy.mockRestore();
    expect(new Set(seen)).toEqual(new Set([1234]));
  });
});

describe("sweep", () => {
  it("after a restart, the next poll turns a timeout row ok from the caches, with no new requests", async () => {
    const slow = new TestPrices();
    slow.gate = deferred().promise; // the first process never gets its answer
    const a = setup({ prices: slow, timeoutMs: 20 });
    const r = await ingest(a, "synthetic_ceo_multi_p.xml", "T-1", FRESH);
    expect(row(a, r.signalIds[0]).status).toBe("timeout");

    // "Restart": a new enricher over the same database; the pending promise of the old one is gone.
    const fast = new TestPrices();
    const b = new Enricher({ db: a.db, facts: new SecFactsSource(a.client, fake.url), price: fast, timeoutMs: 5000, pollBudgetMs: 30_000, log: () => undefined });
    // Meanwhile the caches got filled (by another signal's prefetch, say).
    await ensureBars(a.db, fast, "ACMR", "2026-11-06");
    await ensureFacts(a.db, new SecFactsSource(a.client, fake.url), ACME, NOW, null);
    const requests = fake.requests.length;
    const calls = fast.calls;

    const healed = b.sweep(NOW);
    expect(healed).toBe(1);
    expect(row(a, r.signalIds[0]).status).toBe("ok");
    expect(fake.requests.length).toBe(requests);
    expect(fast.calls).toBe(calls);
  });

  it("runs at the start of pollAll", async () => {
    const slow = new TestPrices();
    slow.gate = deferred().promise;
    const a = setup({ prices: slow, timeoutMs: 20 });
    const r = await ingest(a, "synthetic_ceo_multi_p.xml", "T-1", FRESH);
    const fast = new TestPrices();
    const b = new Enricher({ db: a.db, facts: new SecFactsSource(a.client, fake.url), price: fast, timeoutMs: 5000, pollBudgetMs: 30_000, log: () => undefined });
    await ensureBars(a.db, fast, "ACMR", "2026-11-06");
    await ensureFacts(a.db, new SecFactsSource(a.client, fake.url), ACME, NOW, null);
    a.db.prepare("UPDATE company SET active = 0").run(); // nothing to poll: only the sweep runs
    await pollAll(a.db, a.client, fake.urls, NOW, { enrich: b });
    expect(row(a, r.signalIds[0]).status).toBe("ok");
  });

  it("a row whose caches are still empty stays timeout and starts a background fetch that completes it", async () => {
    const slow = new TestPrices();
    slow.gate = deferred().promise;
    const a = setup({ prices: slow, timeoutMs: 20 });
    const r = await ingest(a, "synthetic_ceo_multi_p.xml", "T-1", FRESH);
    a.db.prepare("DELETE FROM company_facts_cache").run();
    const fast = new TestPrices();
    const b = new Enricher({ db: a.db, facts: new SecFactsSource(a.client, fake.url), price: fast, timeoutMs: 5000, pollBudgetMs: 30_000, log: () => undefined });
    expect(b.sweep(NOW)).toBe(0);
    expect(row(a, r.signalIds[0]).status).toBe("timeout");
    await b.idle();
    expect(row(a, r.signalIds[0]).status).toBe("ok");
  });

  it("ignores waiting rows of signals filed more than 7 days ago", async () => {
    const slow = new TestPrices();
    slow.gate = deferred().promise;
    const a = setup({ prices: slow, timeoutMs: 20 });
    const r = await ingest(a, "synthetic_ceo_multi_p.xml", "T-1", FRESH);
    a.db.prepare("UPDATE enrichment SET status = 'timeout'").run();
    const later = new Date("2026-11-20T15:00:00Z");
    expect(a.enricher.sweep(later)).toBe(0);
    expect(row(a, r.signalIds[0]).asOf).toBe(NOW.toISOString());
  });
});

describe("polling", () => {
  const path = `/submissions/CIK${ACME}.json`;
  const withPeriodic = (periodic: string | null, extra: { acc: string; doc: string; date: string }[]) => {
    const body = JSON.parse(fake.bodies.get(path) ?? readFileSync(join(process.cwd(), "tests", "fixtures", "submissions", `CIK${ACME}.json`), "utf8"));
    const r = body.filings.recent;
    for (const e of extra) {
      r.accessionNumber.unshift(e.acc);
      r.filingDate.unshift(e.date);
      r.form.unshift("4");
      r.primaryDocument.unshift(`xslF345X05/${e.doc}`);
    }
    if (periodic) {
      r.accessionNumber.unshift(periodic);
      r.filingDate.unshift("2026-11-05");
      r.form.unshift("10-Q");
      r.primaryDocument.unshift("q.htm");
    }
    fake.bodies.set(path, JSON.stringify(body));
  };
  const factsRequests = () => fake.paths("companyfacts").length;

  it("the periodic accession is stored from the submissions body already fetched: no extra request", async () => {
    const c = setup();
    c.db.prepare("UPDATE company SET active = (cik = ?)").run(ACME);
    const plain = fake.paths("submissions").length;
    await pollAll(c.db, c.client, fake.urls, NOW, {});
    const without = fake.requests.length;

    const d = setup();
    d.db.prepare("UPDATE company SET active = (cik = ?)").run(ACME);
    fake.requests = [];
    withPeriodic("0009000001-26-000099", []);
    await pollAll(d.db, d.client, fake.urls, NOW, { enrich: d.enricher });
    expect(plain).toBe(0);
    expect(fake.paths("submissions")).toHaveLength(1);
    expect(d.db.prepare("SELECT latest_periodic_accession FROM company_cursor WHERE cik = ?").pluck().get(ACME)).toBe("0009000001-26-000099");
    expect(without).toBeGreaterThan(0);
  });

  it("companyfacts are fetched when a signal needs them, and again only after a new 10-Q or 10-K", async () => {
    const c = setup();
    c.db.prepare("UPDATE company SET active = (cik = ?)").run(ACME);
    withPeriodic("0009000001-26-000099", []);
    await pollAll(c.db, c.client, fake.urls, NOW, { enrich: c.enricher });
    expect(factsRequests()).toBe(1); // the first poll ingested the company's history

    // A new Form 4 and no new periodic filing: the cache holds.
    withPeriodic(null, [{ acc: "0009990001-26-000010", doc: "synthetic_ceo_multi_p.xml", date: "2026-11-05" }]);
    await pollAll(c.db, c.client, fake.urls, NOW, { enrich: c.enricher });
    expect(factsRequests()).toBe(1);

    // Another Form 4 and a new 10-Q: one refresh.
    const body = JSON.parse(fake.bodies.get(path)!);
    body.filings.recent.accessionNumber.unshift("0009000001-26-000100");
    body.filings.recent.filingDate.unshift("2026-11-06");
    body.filings.recent.form.unshift("10-Q");
    body.filings.recent.primaryDocument.unshift("q2.htm");
    fake.bodies.set(path, JSON.stringify(body));
    withPeriodic(null, [{ acc: "0009990001-26-000011", doc: "synthetic_p_mixed_codes.xml", date: "2026-11-06" }]);
    await pollAll(c.db, c.client, fake.urls, NOW, { enrich: c.enricher });
    expect(factsRequests()).toBe(2);
    expect(c.db.prepare("SELECT last_periodic_accession FROM company_facts_cache WHERE cik = ?").pluck().get(ACME)).toBe("0009000001-26-000100");
  });

  it("a poll with no enricher behaves as before: no companyfacts, no enrichment, no cursor column written", async () => {
    const c = setup();
    c.db.prepare("UPDATE company SET active = (cik = ?)").run(ACME);
    withPeriodic("0009000001-26-000099", []);
    await pollAll(c.db, c.client, fake.urls, NOW, {});
    expect(factsRequests()).toBe(0);
    expect(c.db.prepare("SELECT count(*) FROM enrichment").pluck().get()).toBe(0);
    expect(c.db.prepare("SELECT latest_periodic_accession FROM company_cursor WHERE cik = ?").pluck().get(ACME)).toBeNull();
  });
});

describe("safety", () => {
  it("an enrichment that cannot be stored never blocks the alert", async () => {
    const c = setup();
    c.db.exec("DROP TABLE enrichment");
    const r = await ingest(c, "synthetic_ceo_multi_p.xml", "T-1", FRESH);
    expect(r.status).toBe("ok");
    expect(alerts(c)).toBe(1);
  });
});

describe("sweep safety", () => {
  const MIN = 60_000;

  /** An enricher whose clock the test moves, over a database holding one ingested ACME signal. */
  async function waiting(prices: TestPrices) {
    const time = { t: Date.parse("2026-11-06T15:00:00Z") };
    const c = setup({ prices, clock: () => time.t, timeoutMs: 5000 });
    const r = await ingest(c, "synthetic_ceo_multi_p.xml", "T-1", FRESH);
    return { c, time, id: r.signalIds[0] };
  }
  const wait = (c: Ctx, id: number) => {
    c.db.prepare("UPDATE enrichment SET status = 'timeout' WHERE signal_id = ?").run(id); // as if left waiting by a restart
  };
  const empty = (c: Ctx) => {
    c.db.prepare("DELETE FROM price_bar").run();
    c.db.prepare("DELETE FROM price_fetch").run();
    c.db.prepare("DELETE FROM company_facts_cache").run();
  };

  it("provider down across 3 polls: one attempt, then none", async () => {
    const prices = new TestPrices();
    const { c, time, id } = await waiting(prices);
    wait(c, id);
    empty(c);
    prices.fail = new PriceProviderError("unavailable", "down");
    prices.calls = 0;
    const requests = fake.requests.length;
    for (let poll = 0; poll < 3; poll++) {
      c.enricher.sweep(new Date(time.t));
      await c.enricher.idle();
      time.t += 10 * MIN;
    }
    expect(prices.calls).toBe(1);
    expect(fake.requests.length - requests).toBe(1); // one companyfacts request too
    expect(row(c, id).status).toBe("partial"); // settled by the one failed attempt, so later sweeps skip it
  });

  it("a key that failed less than 30 minutes ago is left alone, and tried again after", async () => {
    const prices = new TestPrices();
    prices.fail = new PriceProviderError("unavailable", "down");
    const { c, time, id } = await waiting(prices); // the ingest's own attempt failed at t0
    expect(prices.calls).toBe(1);
    empty(c);
    wait(c, id);
    time.t += 10 * MIN;
    c.enricher.sweep(new Date(time.t));
    await c.enricher.idle();
    expect(prices.calls).toBe(1);
    expect(row(c, id).status).toBe("timeout");

    time.t += 21 * MIN; // 31 minutes since the failure
    c.enricher.sweep(new Date(time.t));
    await c.enricher.idle();
    expect(prices.calls).toBe(2);
  });

  it("two waiting rows of the same ticker start one fetch, and a hung fetch is joined, not doubled", async () => {
    const prices = new TestPrices();
    const { c, time, id } = await waiting(prices);
    const second = await ingest(c, "synthetic_p_mixed_codes.xml", "T-2", FRESH);
    const id2 = second.signalIds[0];
    empty(c);
    wait(c, id);
    wait(c, id2);
    prices.calls = 0;
    const requests = fake.requests.length;
    prices.gate = deferred().promise; // the fetch hangs
    c.enricher.sweep(new Date(time.t));
    expect(prices.calls).toBe(1);
    c.enricher.sweep(new Date(time.t + MIN));
    c.enricher.sweep(new Date(time.t + 2 * MIN));
    expect(prices.calls).toBe(1);
    expect(fake.requests.length - requests).toBeLessThanOrEqual(1);
  });

  it("background fetches count in price_call_hourly like any other", async () => {
    const prices = new TestPrices();
    const { c, time, id } = await waiting(prices);
    const before = c.db.prepare("SELECT coalesce(sum(calls), 0) FROM price_call_hourly").pluck().get() as number;
    empty(c);
    wait(c, id);
    c.enricher.sweep(new Date(time.t));
    await c.enricher.idle();
    expect(c.db.prepare("SELECT sum(calls) FROM price_call_hourly").pluck().get()).toBe(before + 1);
    expect(row(c, id).status).toBe("ok");
  });
});

describe("push line at evaluation time", () => {
  it("an ok snapshot puts the valuation line in the queued alert, after the score line, title unchanged", async () => {
    const c = setup();
    const r = await ingest(c, "synthetic_ceo_multi_p.xml", "T-1", FRESH);
    expect(row(c, r.signalIds[0]).status).toBe("ok");
    const p = payload(c);
    const lines = p.body.split("\n") as string[];
    const at = lines.findIndex((l) => l.startsWith("Score "));
    expect(lines[at + 1]).toMatch(/^P\/E \d+\.\d \(\d+\.\d at buy\) · \d+% (above|below) 200-DMA · 52w \d+%$/);
    expect(p.body.length).toBeLessThanOrEqual(1024);
    expect(p.title).not.toMatch(/P\/E/);
  });

  it("a partial snapshot shows the parts it has; a timeout or failed one shows none", async () => {
    const down = new TestPrices();
    down.fail = new PriceProviderError("unavailable", "x");
    const partial = setup({ prices: down });
    await ingest(partial, "synthetic_ceo_multi_p.xml", "T-1", FRESH);
    expect(payload(partial).body).toMatch(/\nP\/E \d+\.\d at buy$/); // fundamentals only: P/E at the insider's price

    fake.rules = [{ match: "companyfacts", status: 500, times: 99 }];
    const failed = setup({ prices: down });
    await ingest(failed, "synthetic_ceo_multi_p.xml", "T-1", FRESH);
    expect(payload(failed).body).not.toMatch(/P\/E|200-DMA|52w/);
  });

  it("an older signal (no price half) still shows P/E at the buy price", async () => {
    const c = setup({ windowDays: 0 });
    await ingest(c, "synthetic_ceo_multi_p.xml", "T-1", "2026-11-04");
    expect(payload(c).body).toMatch(/\nP\/E \d+\.\d at buy$/);
  });
});
