import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { loadConfig } from "@/lib/config";
import { buildEnricher } from "@/lib/enrich/providers";
import { loadEnrichment } from "@/lib/enrich/store";
import { ingestBatch, ingestFiling } from "@/lib/ingest";
import { buildClusters, buildSignals, buildStatus, buildTicker } from "@/lib/mcp/build";
import { pollAll } from "@/lib/poll/poll-all";
import { allLiveSignals } from "@/lib/queries/signals";
import { loadReturnCandidates } from "@/lib/returns/eligibility";
import { readInvestorSeed, seedInvestors } from "@/lib/investors/seed";
import { ingestStakeFiling } from "@/lib/investors/stake-ingest";
import { ingestF13Filing } from "@/lib/investors/f13-ingest";
import { setManualCusip } from "@/lib/investors/cusip";
import { seedSample, seedSampleInvestorFilings } from "@/lib/seed-sample";
import { storeTickerMap } from "@/lib/sec/ticker-map";
import { upsertCompany } from "@/lib/store/companies";
import { fixtureXml } from "../sec/fixtures";
import { FakeSec, NOW_ISO, testClient } from "../poll/fake-sec";
import { FIXTURES } from "../signals/helpers";
import { ACTIVIST_CIK, SMPLX_CIK, f13Xml, ingestInvestor, investorId, notifications, setupInvestorDb, type Db } from "./helpers";

const NOW = new Date(NOW_ISO);
const ACME = "0009000001";
const titles = (db: Db) => notifications(db).map((n) => JSON.parse(n.payload_json).title as string);

/** The ACME CEO fixture re-issued at another issuer (CIK and ticker swapped). */
const ceoAt = (cik: string, ticker: string) => fixtureXml("synthetic_ceo_multi_p.xml").replace("0009000001", cik).replaceAll("ACMR", ticker);

describe("alerts are scoped to the investor's own signals", () => {
  it("an issuer's CEO at an excluded issuer still alerts, as before", () => {
    const db = setupInvestorDb();
    ingestInvestor(db, "synthetic_investor_excluded.xml", "I-X", "2026-11-19"); // the investor's own: silent
    ingestFiling(db, { accession: "C-1", filedAt: "2026-11-06", issuerCik: SMPLX_CIK, xml: ceoAt(SMPLX_CIK, "SMPLX") }, { now: new Date("2026-11-06T15:00:00Z") });
    expect(db.prepare("SELECT count(*) FROM signal WHERE investor_id IS NOT NULL").pluck().get()).toBe(1);
    expect(titles(db)).toEqual(["SMPLX · CEO buy · $35K · +35%"]);
  });

  it("a disabled investor's signals go through the alert rules as if not followed", () => {
    const db = setupInvestorDb();
    db.prepare("UPDATE investor SET enabled = 0").run();
    db.prepare("UPDATE alert_rule SET include_directors = 1").run();
    ingestInvestor(db, "synthetic_investor_buy_large.xml", "I-1", "2026-11-19"); // 10% owner: no alert rule matches it
    expect(notifications(db)).toEqual([]);
    ingestInvestor(db, "synthetic_investor_director.xml", "I-D", "2026-11-19"); // a director over $250K: the director rule does
    const rows = notifications(db);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ kind: "signal" });
    expect(rows[0].rule_id).not.toBeNull();
    // Enabling it again: the investor rule takes over for new filings.
    db.prepare("UPDATE investor SET enabled = 1").run();
    ingestInvestor(db, "synthetic_investor_buy_large.xml", "I-1B", "2026-11-19", { xml: fixtureXml("synthetic_investor_buy_large.xml") });
    expect(notifications(db).at(-1)!.kind).toBe("investor");
  });

  it("an exclusion is only for its own investor: another investor's buy at the issuer still alerts", () => {
    const db = setupInvestorDb([
      { slug: "sample-activist", displayName: "Sample Activist LP (synthetic)", filers: [{ cik: ACTIVIST_CIK }], enabled: true, excludeTickers: ["SMPLX"] },
      { slug: "other", displayName: "Other Fund", filers: [{ cik: "0009999002" }], enabled: true, excludeTickers: [] },
    ]);
    ingestInvestor(db, "synthetic_investor_joint.xml", "I-J", "2026-11-19"); // GP is "other"'s filer too, but LP's group wins by first owner
    expect(investorId(db, "other")).toBeGreaterThan(0);
    const xml = fixtureXml("synthetic_investor_excluded.xml").replace("0009999001", "0009999002");
    ingestFiling(db, { accession: "O-1", filedAt: "2026-11-19", issuerCik: "0009999002", fromFilerCik: "0009999002", xml }, { now: new Date("2026-11-19T15:00:00Z") });
    expect(titles(db).some((t) => t.startsWith("Other Fund") && t.includes("SMPLX"))).toBe(true);
  });
});

describe("the API sees only source='watchlist'", () => {
  /** The watch-list filings only, or the same plus every kind of investor row. */
  function build(withInvestor: boolean) {
    const db = setupInvestorDb();
    for (const cik of [ACME, "0009000006"]) upsertCompany(db, { cik, ticker: cik === ACME ? "ACMR" : "FLCN", name: null, source: "in_manual" }, "2026-11-01");
    if (withInvestor) {
      // 10c: a 13F of the followed investor that holds ACME, filed before the watch-list signals arrive: new signals at ACME
      // get the +1 badge and nothing else about the API output changes.
      storeTickerMap(db, JSON.stringify({ "0": { cik_str: 9000001, ticker: "ACMR", title: "Acme Robotics Corp" } }), NOW);
      setManualCusip(db, "096710107", "ACMR", NOW);
      ingestF13Filing(db, { accession: "F-1", filerCik: ACTIVIST_CIK, investorId: investorId(db), filedAt: "2026-10-15", primaryXml: f13Xml("synthetic_hr_mixed", "primary_doc.xml"), infoTableXml: f13Xml("synthetic_hr_mixed", "infotable.xml") }, NOW);
    }
    ingestBatch(db, FIXTURES, { now: NOW });
    if (withInvestor) {
      for (const [file, acc] of [
        ["synthetic_investor_buy_large.xml", "I-1"], ["synthetic_investor_buy_large_4a.xml", "I-1A"], ["synthetic_investor_buy_small.xml", "I-2"],
        ["synthetic_investor_excluded.xml", "I-3"], ["synthetic_investor_joint.xml", "I-4"], ["synthetic_investor_director.xml", "I-5"],
      ] as const) ingestInvestor(db, file, acc, "2026-11-25");
      ingestInvestor(db, "synthetic_malformed.xml", "I-BAD", "2026-11-25");
      // 13D/13G (10b): live and historical stakes, a legacy filing and a malformed one add no API output either.
      const stake = (acc: string, form: string, file: string | null, historical: boolean) =>
        ingestStakeFiling(db, { accession: acc, filerCik: ACTIVIST_CIK, investorId: investorId(db), formType: form, filedAt: "2026-11-25", xml: file ? readFileSync(join(process.cwd(), "tests", "fixtures", "sched13", file), "utf8") : null, historical }, NOW);
      stake("K-1", "SCHEDULE 13D", "synthetic_13d_new.xml", false);
      stake("K-2", "SCHEDULE 13G/A", "synthetic_13g_a.xml", false);
      stake("K-3", "SCHEDULE 13D/A", "synthetic_13d_a_below5.xml", true);
      stake("K-4", "SC 13D", null, true);
      stake("K-5", "SCHEDULE 13D", "synthetic_13d_malformed.xml", true);
    }
    return db;
  }
  const A = build(false);
  const B = build(true);

  const BADGE = /^Superinvestor-held \(/;
  type Part = { label: string; points: number };
  /** The output with each badged signal's `score` and `score_parts` as they would be without the badge; counts them. */
  function unbadged(v: unknown, seen = { n: 0 }): unknown {
    if (Array.isArray(v)) return v.map((x) => unbadged(x, seen));
    if (v === null || typeof v !== "object") return v;
    const o = v as Record<string, unknown>;
    const parts = o.score_parts;
    const badge = Array.isArray(parts) ? (parts as Part[]).filter((p) => BADGE.test(p.label)) : [];
    if (badge.length > 0) {
      expect(badge).toHaveLength(1);
      expect(badge[0].points).toBe(1);
      seen.n++;
      return { ...Object.fromEntries(Object.entries(o).map(([k, x]) => [k, unbadged(x, seen)])), score: (o.score as number) - 1, score_parts: (parts as Part[]).filter((p) => !BADGE.test(p.label)) };
    }
    return Object.fromEntries(Object.entries(o).map(([k, x]) => [k, unbadged(x, seen)]));
  }
  /** Keys and value types only (arrays: the set of element shapes), so a shape change shows even where values are allowed to differ. */
  function shape(v: unknown): unknown {
    if (Array.isArray(v)) return [...new Set(v.map((x) => JSON.stringify(shape(x))))].sort();
    if (v === null) return "null";
    if (typeof v === "object") return Object.fromEntries(Object.entries(v as object).map(([k, x]) => [k, shape(x)]).sort(([a], [b]) => String(a).localeCompare(String(b))));
    return typeof v;
  }
  /** The 10e additions that legitimately differ with investor data: the badge detail, the Big investors card, status counts. */
  function withoutInvestorFields(v: unknown): unknown {
    if (Array.isArray(v)) return v.map(withoutInvestorFields);
    if (v === null || typeof v !== "object") return v;
    return Object.fromEntries(
      Object.entries(v as object).filter(([k]) => k !== "superinvestor" && k !== "investors").map(([k, x]) => [k, withoutInvestorFields(x)]),
    );
  }
  /** B (with investor filings and a 13F) against A: same shape, same output, except the +1 badge on badged signals and the 10e investor fields. */
  function same(b: unknown, a: unknown): number {
    expect(shape(withoutInvestorFields(b))).toEqual(shape(withoutInvestorFields(a)));
    const seen = { n: 0 };
    expect(withoutInvestorFields(unbadged(b, seen))).toEqual(withoutInvestorFields(a));
    return seen.n;
  }

  it("/signals is identical with and without investor filings (days=400, plan and round trips included)", () => {
    const q = { days: 400, minScore: 0, heldOnly: false, watchedOnly: false, includePlan: true, includeRoundTrips: true, source: "watchlist" } as const;
    expect(B.prepare("SELECT count(*) FROM signal WHERE source = 'investor'").pluck().get()).toBeGreaterThan(0);
    expect(same(buildSignals(B, q, NOW), buildSignals(A, q, NOW))).toBeGreaterThan(0); // the ACME signals carry the badge
    expect(same(buildSignals(B, { ...q, watchedOnly: true }, NOW), buildSignals(A, { ...q, watchedOnly: true }, NOW))).toBeGreaterThan(0);
    expect(B.prepare("SELECT count(*) FROM signal WHERE superinvestor_json IS NOT NULL AND source = 'investor'").pluck().get()).toBe(0);
  });

  it("/ticker is identical for a watch-list ticker and 404s for a followed-only one", () => {
    expect(same(buildTicker(B, "ACMR", NOW), buildTicker(A, "ACMR", NOW))).toBeGreaterThan(0);
    for (const sym of ["IRWP", "LRKD", "MRLW", "PNCR"]) expect(buildTicker(B, sym, NOW), sym).toBeNull();
    // SMPLX has a followed 13D stake: not on the watch list, so only the investors section is served (tracked: false), never its signals.
    const smplx = buildTicker(B, "SMPLX", NOW)!;
    expect(smplx).toMatchObject({ tracked: false, signals: [], clusters: [], plan_count: 0, held_via: null });
    expect(smplx.investors?.every((i) => i.trades.length === 0)).toBe(true);
  });

  it("/clusters and /status are identical (parse errors count filings only)", () => {
    same(buildClusters(B, { days: 400 }, NOW), buildClusters(A, { days: 400 }, NOW));
    expect(withoutInvestorFields(buildStatus(B, "mock", NOW))).toEqual(withoutInvestorFields(buildStatus(A, "mock", NOW)));
    expect(B.prepare("SELECT count(*) FROM filer_parse_error").pluck().get()).toBe(2); // the Form 4 and the 13D
  });

  it("a signal stored as 'investor' keeps that source if its issuer is watched later (not relabelled, still not served)", () => {
    const db = build(false);
    ingestFiling(db, { accession: "W-1", filedAt: "2026-11-25", issuerCik: "0009700001", xml: fixtureXml("synthetic_investor_buy_large.xml") }, { now: NOW });
    upsertCompany(db, { cik: "0009700001", ticker: "IRWP", name: "Ironwood", source: "in_manual" }, "2026-11-01");
    expect(db.prepare("SELECT source FROM signal WHERE issuer_cik = '0009700001'").pluck().get()).toBe("investor"); // stored before it was watched
  });
});

describe("returns and the Score check leave out investor-source signals", () => {
  it("loadReturnCandidates and allLiveSignals skip them", () => {
    const db = setupInvestorDb();
    upsertCompany(db, { cik: ACME, ticker: "ACMR", name: null, source: "in_manual" }, "2026-11-01");
    ingestBatch(db, FIXTURES.slice(0, 1), { now: NOW });
    ingestInvestor(db, "synthetic_investor_buy_large.xml", "I-1", "2026-11-19");
    expect(db.prepare("SELECT count(*) FROM signal").pluck().get()).toBe(2);
    expect(loadReturnCandidates(db, "2026-11-26").map((c) => c.cik)).toEqual([ACME]);
    expect(allLiveSignals(db).map((s) => s.issuerCik)).toEqual([ACME]);
  });
});

describe("enrichment of signals that arrive through the filer path", () => {
  const sec = new FakeSec();
  beforeAll(() => sec.start());
  afterAll(() => sec.stop());

  it("a watch-list issuer's filer-path signal is enriched at ingest; followed-only issuers get no row, not even from the sweep", async () => {
    sec.rules = [];
    sec.bodies.clear();
    const db = setupInvestorDb();
    upsertCompany(db, { cik: "0009700001", ticker: "IRWP", name: "Ironwood Packaging", source: "in_manual" }, "2026-11-01");
    const enricher = buildEnricher(db, loadConfig({ ENRICH_PRICE_WINDOW_DAYS: "400" }), null, "http://127.0.0.1:1")!;
    // The watch-list company is also polled itself: give it an empty list so only the filer path finds the filing.
    sec.bodies.set("/submissions/CIK0009700001.json", JSON.stringify({ filings: { recent: { accessionNumber: [], filingDate: [], form: [], primaryDocument: [] } } }));
    const { client } = testClient();
    await pollAll(db, client, sec.urls, NOW, { enrich: enricher });

    const bySource = (source: string) => db.prepare("SELECT id, issuer_cik FROM signal WHERE source = ?").all(source) as { id: number; issuer_cik: string }[];
    const watch = db.prepare("SELECT id FROM signal WHERE issuer_cik = '0009700001'").pluck().all() as number[];
    expect(watch.length).toBeGreaterThan(0);
    for (const id of watch) expect(loadEnrichment(db, id), "watch-list signal enriched").not.toBeNull();
    const followed = bySource("investor");
    expect(followed.length).toBeGreaterThan(0);
    for (const s of followed) expect(loadEnrichment(db, s.id), "followed-only signal has no row").toBeNull();

    await enricher.fillMissing(NOW);
    for (const s of followed) expect(loadEnrichment(db, s.id)).toBeNull();
  });

  it("the sweep picks up a watch-list signal the filer path could not enrich", async () => {
    const db = setupInvestorDb();
    upsertCompany(db, { cik: "0009700001", ticker: "IRWP", name: "Ironwood Packaging", source: "in_manual" }, "2026-11-01");
    ingestInvestor(db, "synthetic_investor_buy_large.xml", "I-1", "2026-11-19"); // no enricher: stored without a row
    const id = db.prepare("SELECT id FROM signal").pluck().get() as number;
    expect(loadEnrichment(db, id)).toBeNull();
    const enricher = buildEnricher(db, loadConfig({ ENRICH_PRICE_WINDOW_DAYS: "400" }), null, "http://127.0.0.1:1")!;
    expect(await enricher.fillMissing(NOW)).toBe(1);
    expect(loadEnrichment(db, id)).not.toBeNull();
  });
});

describe("the sample stack logs one would-be investor push", () => {
  it("two held investor rows: the large buy and its 4/A repush; the rest are historical", async () => {
    const TODAY = "2026-12-10";
    const db = setupInvestorDb(readInvestorSeed());
    storeTickerMap(db, readFileSync(join(process.cwd(), "tests", "fixtures", "sample", "company_tickers.json"), "utf8"), new Date(`${TODAY}T12:00:00Z`));
    seedInvestors(db, readInvestorSeed(), new Date(`${TODAY}T12:00:00Z`));
    seedSample(db, TODAY);
    await seedSampleInvestorFilings(db, TODAY);
    const rows = notifications(db).filter((n) => n.kind === "investor");
    expect(rows).toHaveLength(2);
    expect(JSON.parse(rows[0].payload_json).title).toContain("buys IRWP");
    expect(JSON.parse(rows[0].payload_json).title).toContain("$1.8M");
    expect(JSON.parse(rows[1].payload_json).title).toContain("$3.6M");
    expect(JSON.parse(rows[1].payload_json).body).toContain("Amended");
  });
});
