import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadConfig } from "@/lib/config";
import { loadReturnCandidates } from "@/lib/returns/eligibility";
import { ingestFiling } from "@/lib/ingest";
import { buildEnricher } from "@/lib/enrich/providers";
import { clearFolioCache } from "@/lib/watchlist/folioprism";
import { refreshFromFolioPrism } from "@/lib/watchlist/refresh";
import { addTickers, removeTickers } from "@/lib/watchlist/watch";
import { startFakeFolio, type FakeFolio } from "../folioprism/fake-folioprism";
import { fixtureXml } from "../sec/fixtures";
import { ingestInvestor, notifications, setupInvestorDb, type Db } from "./helpers";

const NOW = new Date("2026-11-26T12:00:00Z");
const PNCR = "0009700004";
let fake: FakeFolio;
beforeEach(() => clearFolioCache());
afterEach(() => fake?.close());

/** The investor as a director at PNCR (source 'investor', historical backfill) and PNCR's CEO buy, 16 days apart. */
function setup(): Db {
  const db = setupInvestorDb();
  db.prepare("INSERT INTO ticker_map (ticker, cik, name, updated_at) VALUES ('PNCR', ?, 'Pinecrest Biologics', 't')").run(PNCR);
  ingestInvestor(db, "synthetic_investor_director.xml", "I-D", "2026-11-19", { historical: true });
  const ceo = fixtureXml("synthetic_ceo_multi_p.xml").replace("0009000001", PNCR).replaceAll("ACMR", "PNCR");
  ingestFiling(db, { accession: "C-1", filedAt: "2026-11-06", issuerCik: PNCR, xml: ceo, historical: true }, { now: NOW });
  return db;
}
const sources = (db: Db) => db.prepare("SELECT source FROM signal ORDER BY id").pluck().all();
const clusters = (db: Db) => db.prepare("SELECT insider_count FROM cluster WHERE issuer_cik = ?").pluck().all(PNCR);

describe("an issuer that becomes watched takes its followed-investor signals with it", () => {
  it("before: investor source, no cluster, not in returns; the CEO's own signal is already watch-list", () => {
    const db = setup();
    expect(sources(db)).toEqual(["investor", "watchlist"]);
    expect(clusters(db)).toEqual([]);
    expect(loadReturnCandidates(db, "2026-11-26").map((c) => c.signalId)).toEqual([2]);
  });

  it("adding the ticker relabels the signals, recomputes clusters, and creates no notification", () => {
    const db = setup();
    const before = notifications(db).length;
    addTickers(db, ["PNCR"], "2026-11-26");
    expect(sources(db)).toEqual(["watchlist", "watchlist"]);
    expect(clusters(db)).toEqual([2]); // the director and the CEO: two insiders, one officer
    expect(notifications(db)).toHaveLength(before);
    expect(db.prepare("SELECT count(*) FROM notification_log WHERE kind = 'cluster'").pluck().get()).toBe(0);
    // The returns job sees both now.
    expect(loadReturnCandidates(db, "2026-11-26").map((c) => c.signalId)).toEqual([1, 2]);
  });

  it("the existing enrichment sweep picks them up", async () => {
    const db = setup();
    const enricher = buildEnricher(db, loadConfig({ ENRICH_PRICE_WINDOW_DAYS: "400" }), null, "http://127.0.0.1:1")!;
    const waiting = () => enricher.missingSignals(NOW).map((m) => m.id);
    expect(waiting()).toEqual([2]); // followed only: not swept
    addTickers(db, ["PNCR"], "2026-11-26");
    expect(waiting().sort()).toEqual([1, 2]);
    // (Fetching is the sweep's own business; here the issuer is unknown to the mock facts and would only cool down.)
  });

  it("one direction only: leaving the watch list changes nothing", () => {
    const db = setup();
    addTickers(db, ["PNCR"], "2026-11-26");
    removeTickers(db, ["PNCR"]);
    expect(db.prepare("SELECT active FROM company WHERE cik = ?").pluck().get(PNCR)).toBe(0);
    expect(sources(db)).toEqual(["watchlist", "watchlist"]);
  });

  it("an issuer that stays unwatched keeps its investor signals", () => {
    const db = setup();
    addTickers(db, ["NOPE"], "2026-11-26");
    expect(sources(db)).toEqual(["investor", "watchlist"]);
  });

  it("the FolioPrism refresh does the same when it makes the issuer active", async () => {
    const db = setup();
    fake = await startFakeFolio({ "/api/holdings": [{ ticker: "PNCR" }], "/api/analysis": { intersection: { rows: [], coverage: { items: [{ ticker: "PNCR", source: "direct" }] } } } });
    await refreshFromFolioPrism(db, loadConfig({ FOLIOPRISM_URL: fake.url }), NOW);
    expect(db.prepare("SELECT active, in_followed, in_direct FROM company WHERE cik = ?").get(PNCR)).toEqual({ active: 1, in_followed: 1, in_direct: 1 });
    expect(sources(db)).toEqual(["watchlist", "watchlist"]);
    expect(clusters(db)).toEqual([2]);
    expect(db.prepare("SELECT held_via FROM signal WHERE id = 1").pluck().get()).toBe("direct");
  });
});
