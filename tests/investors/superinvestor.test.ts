import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ingestFiling } from "@/lib/ingest";
import { ingestF13Filing } from "@/lib/investors/f13-ingest";
import { setManualCusip } from "@/lib/investors/cusip";
import { ingestStakeFiling } from "@/lib/investors/stake-ingest";
import { basisText, superinvestorBasis } from "@/lib/investors/superinvestor";
import { SCORE } from "@/lib/signals/score-config";
import { recomputeIssuer } from "@/lib/signals/recompute";
import { addDays } from "@/lib/signals/dates";
import { storeTickerMap } from "@/lib/sec/ticker-map";
import { fixtureXml } from "../sec/fixtures";
import { ACTIVIST_CIK, SAMPLE_ACTIVIST, f13Xml, ingestInvestor, investorId, setupInvestorDb, type Db } from "./helpers";
import type { InvestorSeed } from "@/lib/investors/seed";

const NOW = new Date("2026-11-26T15:00:00Z");
const ACME = "0009000001";
const OTHER: InvestorSeed = { slug: "other", displayName: "Other Fund", filers: [{ cik: "0009999002" }], enabled: true, excludeTickers: [] };
const TICKERS = JSON.stringify({ "0": { cik_str: 9000001, ticker: "ACMR", title: "Acme Robotics Corp" } });

function setup(seeds: InvestorSeed[] = [SAMPLE_ACTIVIST]) {
  const db = setupInvestorDb(seeds);
  storeTickerMap(db, TICKERS, NOW);
  // The mixed 13F's first CUSIP (096710) is pinned to ACME, so a 13F can say "held ACMR".
  setManualCusip(db, "096710107", "ACMR", NOW);
  return db;
}

const dash = (iso: string) => `${iso.slice(5, 7)}-${iso.slice(8, 10)}-${iso.slice(0, 4)}`;
/** Ingest the mixed 13F with its period set to `period` (YYYY-MM-DD), for a filer of the given investor. */
function f13(db: Db, period: string, accession = `F-${period}`, filer = ACTIVIST_CIK, investor = investorId(db), dir = "synthetic_hr_mixed") {
  const sub = (x: string) => x.replace(/\d{2}-\d{2}-\d{4}/g, dash(period));
  return ingestF13Filing(
    db,
    { accession, filerCik: filer, investorId: investor, filedAt: addDays(period, 40), primaryXml: sub(f13Xml(dir, "primary_doc.xml")), infoTableXml: sub(f13Xml(dir, "infotable.xml")) },
    NOW,
  );
}

let n = 0;
/** The ACME CEO fixture as an insider signal; returns its id and txn_date. */
function signal(db: Db, xml = fixtureXml("synthetic_ceo_multi_p.xml")) {
  const id = ingestFiling(db, { accession: `I-${++n}`, filedAt: "2026-11-06", issuerCik: ACME, xml }, { now: new Date("2026-11-06T15:00:00Z") }).signalIds[0];
  return db.prepare("SELECT id, txn_date AS txn, score, score_parts_json AS parts, superinvestor_json AS badge, source FROM signal WHERE id = ?").get(id) as {
    id: number; txn: string; score: number; parts: string; badge: string | null; source: string;
  };
}
const badgePart = (parts: string) => (JSON.parse(parts) as { label: string; points: number }[]).filter((p) => p.label.startsWith("Superinvestor-held"));

/** The same signal, ingested in a database that has no 13F: the score without a badge. */
const baseline = () => signal(setup());

describe("the 13F basis and its window", () => {
  const txn = baseline().txn;

  it.each([
    [0, true],
    [134, true],
    [135, true],
    [136, false],
  ])("a 13F that ended %i days before the transaction date: badge %s", (days, badged) => {
    const db = setup();
    f13(db, addDays(txn, -days));
    const s = signal(db);
    expect(!!s.badge).toBe(badged);
    expect(badgePart(s.parts)).toHaveLength(badged ? 1 : 0);
  });

  it("a 13F that ends after the transaction date does not count", () => {
    const db = setup();
    f13(db, addDays(txn, 1));
    expect(signal(db).badge).toBeNull();
  });

  it("adds exactly +1 and names the investor and the period in the score part", () => {
    const db = setup();
    f13(db, addDays(txn, -60));
    const s = signal(db);
    expect(s.score).toBe(baseline().score + SCORE.superinvestor);
    expect(badgePart(s.parts)).toEqual([{ label: `Superinvestor-held (Sample Activist LP (synthetic), 13F ${addDays(txn, -60)})`, points: 1 }]);
    expect(JSON.parse(s.badge!)).toEqual([{ investor: "Sample Activist LP (synthetic)", basis: [`13F ${addDays(txn, -60)}`] }]);
  });

  it("only the latest 13F counts: a newer period replaces an older one that was in the window", () => {
    const db = setup();
    f13(db, addDays(txn, -100), "F-old");
    f13(db, addDays(txn, 20), "F-new", ACTIVIST_CIK, investorId(db), "synthetic_hr_older_period"); // newer period, ends after txn
    expect(signal(db).badge).toBeNull();
  });

  it("a RESTATEMENT (filed after the original) that drops the issuer removes the basis", () => {
    const db = setup();
    f13(db, addDays(txn, -30), "F-1");
    expect(superinvestorBasis(db, ACME, txn)).toHaveLength(1);
    const sub = (x: string) => x.replace(/\d{2}-\d{2}-\d{4}/g, dash(addDays(txn, -30)));
    // A restatement with only the unrelated Delta row (the BFLD/ACME CUSIP is gone).
    const restated = f13Xml("synthetic_hra_restatement", "infotable.xml").replace(/<infoTable>\s*<nameOfIssuer>BLUEFIELD[\s\S]*?<\/infoTable>/, "");
    ingestF13Filing(db, { accession: "F-2", filerCik: ACTIVIST_CIK, investorId: investorId(db), filedAt: addDays(txn, 20), primaryXml: sub(f13Xml("synthetic_hra_restatement", "primary_doc.xml")), infoTableXml: restated }, NOW);
    expect(superinvestorBasis(db, ACME, txn)).toEqual([]);
  });

  it("an unresolved CUSIP cannot drive a badge", () => {
    const db = setup();
    db.prepare("DELETE FROM cusip_map").run();
    f13(db, addDays(txn, -30));
    expect(signal(db).badge).toBeNull();
  });
});

describe("the open-stake basis", () => {
  const txn = baseline().txn;
  const stakeXml = (file: string, from: string) => readFileSync(join(process.cwd(), "tests", "fixtures", "sched13", file), "utf8").replaceAll(from, ACME);
  const stake = (db: Db, acc: string, form: string, filedAt: string, xml: string | null) =>
    ingestStakeFiling(db, { accession: acc, filerCik: ACTIVIST_CIK, investorId: investorId(db), formType: form, filedAt, xml, historical: true }, NOW);

  it("an open 13D (>= 5%) filed on or before the transaction date earns the badge, with its percent", () => {
    const db = setup();
    stake(db, "S-1", "SCHEDULE 13D", txn, stakeXml("synthetic_13d_cedar_orig.xml", "0009700032"));
    const s = signal(db);
    expect(JSON.parse(s.badge!)).toEqual([{ investor: "Sample Activist LP (synthetic)", basis: ["13D/G 8%"] }]);
    expect(s.score).toBe(baseline().score + 1);
  });

  it("filed after the transaction date: not yet public, no badge", () => {
    const db = setup();
    stake(db, "S-1", "SCHEDULE 13D", addDays(txn, 1), stakeXml("synthetic_13d_cedar_orig.xml", "0009700032"));
    expect(signal(db).badge).toBeNull();
  });

  it("a later 13D/A below 5% closes it; a 13D/A filed after the transaction does not", () => {
    const db = setup();
    stake(db, "S-1", "SCHEDULE 13D", addDays(txn, -30), stakeXml("synthetic_13d_cedar_orig.xml", "0009700032"));
    stake(db, "S-2", "SCHEDULE 13D/A", addDays(txn, -3), stakeXml("synthetic_13d_a_below5.xml", "0009700032"));
    expect(superinvestorBasis(db, ACME, txn)).toEqual([]);
    expect(superinvestorBasis(db, ACME, addDays(txn, -10))).toHaveLength(1);
  });

  it("a legacy filing has no percent and gives no basis", () => {
    const db = setup();
    stake(db, "S-L", "SC 13D", addDays(txn, -30), null);
    expect(superinvestorBasis(db, ACME, txn)).toEqual([]);
  });

  it("13F and an open stake of one investor are one entry with both bases", () => {
    const db = setup();
    stake(db, "S-1", "SCHEDULE 13D", addDays(txn, -30), stakeXml("synthetic_13d_cedar_orig.xml", "0009700032"));
    f13(db, addDays(txn, -30));
    const basis = superinvestorBasis(db, ACME, txn);
    expect(basis).toHaveLength(1);
    expect(basisText(basis)).toBe(`Sample Activist LP (synthetic), 13F ${addDays(txn, -30)} + 13D/G 8%`);
  });
});

describe("exclusions, disabled investors, several investors", () => {
  const txn = baseline().txn;
  const exclude = (db: Db, investor: number) =>
    db.prepare("INSERT INTO investor_excluded_issuer (investor_id, issuer_cik, added_by, created_at) VALUES (?, ?, 'manual', 't')").run(investor, ACME);

  it("an excluded issuer gives no badge for that investor", () => {
    const db = setup();
    f13(db, addDays(txn, -30));
    exclude(db, investorId(db));
    expect(superinvestorBasis(db, ACME, txn)).toEqual([]);
    expect(signal(db).badge).toBeNull();
  });

  it("the same issuer still badges through another investor; exclusions are per investor", () => {
    const db = setup([SAMPLE_ACTIVIST, OTHER]);
    const other = investorId(db, "other");
    f13(db, addDays(txn, -30));
    f13(db, addDays(txn, -20), "F-O", "0009999002", other);
    exclude(db, investorId(db));
    expect(superinvestorBasis(db, ACME, txn).map((b) => b.investor)).toEqual(["Other Fund"]);
  });

  it("a disabled investor gives no badge", () => {
    const db = setup();
    f13(db, addDays(txn, -30));
    db.prepare("UPDATE investor SET enabled = 0").run();
    expect(signal(db).badge).toBeNull();
  });

  it("several investors: one +1, all named, sorted", () => {
    const db = setup([SAMPLE_ACTIVIST, OTHER]);
    f13(db, addDays(txn, -30));
    f13(db, addDays(txn, -20), "F-O", "0009999002", investorId(db, "other"));
    const s = signal(db);
    expect(s.score).toBe(baseline().score + 1);
    const parts = badgePart(s.parts);
    expect(parts).toHaveLength(1);
    expect(parts[0].label).toBe(`Superinvestor-held (Other Fund, 13F ${addDays(txn, -20)}; Sample Activist LP (synthetic), 13F ${addDays(txn, -30)})`);
  });
});

describe("new signals only", () => {
  const txn = baseline().txn;

  it("a 13F that arrives later does not touch stored signals; recompute keeps both the badge and the no-badge", () => {
    const db = setup();
    const before = signal(db); // no 13F yet
    f13(db, addDays(txn, -30));
    const second = signal(db, fixtureXml("synthetic_ceo_multi_p.xml").replace("2026-11-02", "2026-11-03")); // a new signal now
    expect(before.badge).toBeNull();
    expect(second.badge).not.toBeNull();
    const read = () => db.prepare("SELECT id, score, score_parts_json FROM signal ORDER BY id").all();
    const stored = read();
    recomputeIssuer(db, ACME, "2026-11-26");
    expect(read()).toEqual(stored);
    expect(db.prepare("SELECT score FROM signal WHERE id = ?").pluck().get(before.id)).toBe(baseline().score);
  });

  it("a later change of the 13F (even a restatement dropping the issuer) leaves a stored badge alone", () => {
    const db = setup();
    f13(db, addDays(txn, -30));
    const s = signal(db);
    db.prepare("DELETE FROM f13_holding").run();
    db.prepare("UPDATE investor SET enabled = 0").run();
    recomputeIssuer(db, ACME, "2026-11-26");
    expect(db.prepare("SELECT score, superinvestor_json FROM signal WHERE id = ?").get(s.id)).toEqual({ score: s.score, superinvestor_json: s.badge });
  });

  it("a followed investor's own signals (source 'investor') never get the badge", () => {
    const db = setup();
    // Map the investor fixture's issuer (IRWP, 0009700001) to a held CUSIP, then ingest the investor's own buy there.
    db.prepare("INSERT INTO ticker_map (ticker, cik, name, updated_at) VALUES ('IRWP', '0009700001', 'Ironwood Partners Inc', 't')").run();
    setManualCusip(db, "096710107", "IRWP", NOW);
    f13(db, "2026-11-01");
    ingestInvestor(db, "synthetic_investor_buy_large.xml", "I-X", "2026-11-19");
    expect(db.prepare("SELECT source, superinvestor_json FROM signal WHERE investor_id IS NOT NULL").all()).toEqual([{ source: "investor", superinvestor_json: null }]);
  });
});
