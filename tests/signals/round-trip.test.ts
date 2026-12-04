import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { openDb } from "@/lib/db";
import { ingestFiling, type IngestInput } from "@/lib/ingest";
import { listSignals, DEFAULT_FILTERS } from "@/lib/queries/signals";
import { backfillRoundTrips } from "@/lib/signals/round-trip-backfill";
import { recomputeIssuer } from "@/lib/signals/recompute";
import { evaluateRule, loadRules, seedDefaults } from "@/lib/signals/rules";
import { scoreSignal } from "@/lib/signals/score";
import { SCORE } from "@/lib/signals/score-config";
import { fixtureXml } from "../sec/fixtures";
import { FakePushover } from "../notify/fake-pushover";

const setup = () => {
  const db = openDb(":memory:");
  seedDefaults(db);
  return db;
};
type Db = ReturnType<typeof setup>;

const KSTO = "0009000044";
const ingest = (db: Db, i: IngestInput) => ingestFiling(db, i, { now: new Date(`${i.filedAt}T15:00:00Z`) });
const file = (db: Db, name: string, accession: string, filedAt: string, cik: string, xml = fixtureXml(name)) =>
  ingest(db, { accession, filedAt, issuerCik: cik, xml });
const log = (db: Db) => db.prepare("SELECT count(*) FROM notification_log").pluck().get() as number;
const flags = (db: Db) =>
  db.prepare("SELECT f.accession_no AS acc, s.round_trip, s.sold_same_day_shares AS sold, s.score FROM signal s JOIN filing f ON f.id = s.filing_id ORDER BY f.accession_no").all();

describe("round-trip effects", () => {
  it("a CEO round trip worth $360K fires no alert under the default rule; the same buy without a sale does", () => {
    const db = setup();
    file(db, "synthetic_round_trip_ceo.xml", "RT-1", "2026-11-19", KSTO);
    expect(log(db)).toBe(0);
    const noSale = fixtureXml("synthetic_round_trip_ceo.xml").replace(/<nonDerivativeTransaction>(?:(?!<\/nonDerivativeTransaction>)[\s\S])*<transactionCode>S<[\s\S]*?<\/nonDerivativeTransaction>/, "");
    file(db, "", "RT-2", "2026-11-20", KSTO, noSale);
    expect(log(db)).toBe(1);
  });

  it("evaluateRule never matches a round trip, for any role", () => {
    const [rule] = loadRules(setup());
    const s = { role: "CEO" as const, value: "9000000", pctIncrease: "50", newPosition: true, late: false, nonCommon: false, planKind: null };
    expect(evaluateRule(s, rule).matches).toBe(true);
    expect(evaluateRule({ ...s, roundTrip: true }, rule)).toEqual({ matches: false, reasons: ["round trip"] });
    expect(evaluateRule({ ...s, role: "HOLDER_10PCT", roundTrip: true }, { ...rule, includeTenPct: true }).matches).toBe(false);
  });

  it("the score breakdown carries the penalty as its own line", () => {
    const base = { role: "CEO" as const, value: "360000", pctIncrease: null, newPosition: false, late: false, planSuspected: false, heldVia: null, inCluster: false, firstBuy: false };
    const plain = scoreSignal(base);
    const trip = scoreSignal({ ...base, roundTrip: true });
    expect(trip.parts).toContainEqual({ label: "round trip", points: SCORE.roundTrip });
    expect(trip.score).toBe(plain.score + SCORE.roundTrip);
    expect(SCORE.roundTrip).toBeLessThan(0);
  });

  it("stores the flag and the sold shares, and hides round trips from the list unless asked", () => {
    const db = setup();
    file(db, "synthetic_round_trip_10pct.xml", "RT-1", "2026-11-19", "0009000041");
    file(db, "synthetic_partial_sale.xml", "RT-2", "2026-11-19", "0009000042");
    expect(flags(db)).toMatchObject([{ acc: "RT-1", round_trip: 1, sold: "50000" }, { acc: "RT-2", round_trip: 0, sold: "3000" }]);
    const all = { ...DEFAULT_FILTERS, days: 400, watchedOnly: false };
    expect(listSignals(db, all, "2026-11-25").map((r) => r.soldSameDayShares)).toEqual(["3000"]);
    const shown = listSignals(db, { ...all, hideRoundTrips: false }, "2026-11-25");
    expect(shown.map((r) => r.roundTrip).sort()).toEqual([false, true]);
  });

  it("a round-trip insider does not count toward a cluster; the same pair without the sale does", () => {
    const db = setup();
    const trip = fixtureXml("synthetic_round_trip_ceo.xml");
    const buyOnly = trip.replace(/<nonDerivativeTransaction>(?:(?!<\/nonDerivativeTransaction>)[\s\S])*?<transactionCode>S<[\s\S]*?<\/nonDerivativeTransaction>/, "");
    const cfo = (xml: string) =>
      xml.replaceAll("0009100044", "0009100099").replaceAll("Lindqvist Anneli", "Moreau Jules").replace("Chief Executive Officer", "Chief Financial Officer");
    file(db, "", "C-1", "2026-11-19", KSTO, buyOnly);
    file(db, "", "C-2", "2026-11-20", KSTO, cfo(trip));
    expect(db.prepare("SELECT count(*) FROM cluster").pluck().get()).toBe(0);
    file(db, "", "C-3", "2026-11-21", KSTO, cfo(buyOnly).replace("<value>2026-11-18</value>", "<value>2026-11-19</value>"));
    expect(db.prepare("SELECT count(*) FROM cluster").pluck().get()).toBe(1);
  });
});

describe("amendments", () => {
  const original = fixtureXml("synthetic_round_trip_ceo.xml");
  const stripSale = (xml: string) =>
    xml.replace(/<nonDerivativeTransaction>(?:(?!<\/nonDerivativeTransaction>)[\s\S])*?<transactionCode>S<[\s\S]*?<\/nonDerivativeTransaction>/, "");
  const amend = (xml: string, original_date: string) =>
    xml.replace("<documentType>4</documentType>", `<documentType>4/A</documentType>\n    <dateOfOriginalSubmission>${original_date}</dateOfOriginalSubmission>`);

  it("a 4/A that adds the S line flags the signal; the earlier push is not repeated", () => {
    const db = setup();
    file(db, "", "AM-1", "2026-11-19", KSTO, stripSale(original));
    expect(log(db)).toBe(1);
    file(db, "", "AM-2", "2026-11-20", KSTO, amend(original, "2026-11-19"));
    expect(flags(db)).toMatchObject([{ acc: "AM-1" }, { acc: "AM-2", round_trip: 1 }]);
    expect(db.prepare("SELECT superseded_by_filing_id IS NOT NULL FROM signal s JOIN filing f ON f.id = s.filing_id WHERE f.accession_no = 'AM-1'").pluck().get()).toBe(1);
    expect(log(db)).toBe(1);
    expect(listSignals(db, { ...DEFAULT_FILTERS, days: 400, watchedOnly: false }, "2026-11-25")).toHaveLength(0);
  });

  it("a 4/A that removes the S line unflags the signal, and it alerts as new (the round trip never pushed)", () => {
    const db = setup();
    file(db, "", "AM-1", "2026-11-19", KSTO, original);
    expect(log(db)).toBe(0);
    file(db, "", "AM-2", "2026-11-20", KSTO, amend(stripSale(original), "2026-11-19"));
    expect(flags(db)).toMatchObject([{ acc: "AM-1" }, { acc: "AM-2", round_trip: 0, sold: "0" }]);
    expect(log(db)).toBe(1);
  });
});

describe("backfill from stored lines", () => {
  let pushover: FakePushover;
  beforeAll(async () => void (pushover = new FakePushover(), await pushover.start()));
  afterAll(() => pushover.stop());

  it("flags existing signals, rescored and out of clusters, with no alert side effects", () => {
    const db = setup();
    const ceo = fixtureXml("synthetic_round_trip_ceo.xml");
    const buyOnly = ceo.replace(/<nonDerivativeTransaction>(?:(?!<\/nonDerivativeTransaction>)[\s\S])*?<transactionCode>S<[\s\S]*?<\/nonDerivativeTransaction>/, "");
    file(db, "", "B-1", "2026-11-19", KSTO, ceo);
    file(db, "", "B-2", "2026-11-20", KSTO, buyOnly.replaceAll("0009100044", "0009100077").replaceAll("Lindqvist Anneli", "Moreau Jules").replace("<officerTitle>Chief Executive Officer", "<officerTitle>Chief Financial Officer"));
    // Make the data look like it was stored by 0.3.1: no flag, no sold shares, a cluster and a score without the penalty.
    db.prepare("UPDATE signal SET round_trip = 0, sold_same_day_shares = '0'").run();
    recomputeIssuer(db, KSTO, "2026-11-25");
    db.prepare("DELETE FROM notification_log").run();
    expect(db.prepare("SELECT count(*) FROM cluster").pluck().get()).toBe(1);
    const scoreBefore = db.prepare("SELECT score FROM signal ORDER BY id").pluck().all();

    const logBefore = db.prepare("SELECT * FROM notification_log").all();
    expect(backfillRoundTrips(db, "2026-11-25")).toBe(1);
    expect(flags(db)).toMatchObject([{ acc: "B-1", round_trip: 1, sold: "30000" }, { acc: "B-2", round_trip: 0, sold: "0" }]);
    const scoreAfter = db.prepare("SELECT score FROM signal ORDER BY id").pluck().all();
    expect(scoreAfter[0]).not.toBe(scoreBefore[0]);
    expect(db.prepare("SELECT score_parts_json FROM signal ORDER BY id").pluck().get()).toContain("round trip");
    expect(db.prepare("SELECT count(*) FROM cluster").pluck().get()).toBe(0); // the second insider is alone once the round trip is out

    // No alert side effects: nothing evaluated, queued or sent.
    expect(db.prepare("SELECT * FROM notification_log").all()).toEqual(logBefore);
    expect(log(db)).toBe(0);
    expect(pushover.requests).toHaveLength(0);

    // Marked done: a second run changes nothing.
    expect(db.prepare("SELECT name FROM maintenance_done WHERE name = 'round-trip-v1'").pluck().get()).toBe("round-trip-v1");
    expect(backfillRoundTrips(db, "2026-11-25")).toBe(0);
  });
});
