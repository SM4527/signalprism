import { describe, expect, it } from "vitest";
import { ingestFiling } from "@/lib/ingest";
import { backfillTable2Purchases, candidateFilings } from "@/lib/signals/table2-backfill";
import { setupInvestorDb } from "../investors/helpers";
import { fixtureXml } from "../sec/fixtures";

const NOW = new Date("2026-12-12T15:00:00Z");
const ISSUER = "0009700061";

/** A database as 0.6.0 left it: the filing stored, its Class A lines unmarked, no signal, the owner OTHER_OFFICER. */
function oldState(files: [string, string][] = [["synthetic_two_class_derivative.xml", "B-1"]]) {
  const db = setupInvestorDb([]);
  db.prepare("INSERT INTO company (cik, ticker, name, active, in_manual, added_at) VALUES (?, 'MRDX-A', 'Meridian Holdings Co', 1, 1, 't')").run(ISSUER);
  for (const [file, accession] of files) ingestFiling(db, { accession, filedAt: "2026-11-19", issuerCik: ISSUER, xml: fixtureXml(file) }, { now: NOW });
  db.prepare("DELETE FROM cluster_member").run();
  db.prepare("DELETE FROM signal").run();
  db.prepare("UPDATE transaction_line SET convertible_buy = 0").run();
  db.prepare("UPDATE reporting_owner SET role = 'OTHER_OFFICER'").run();
  db.prepare("DELETE FROM notification_log").run();
  return db;
}
const fetchOf = (xmls: Record<string, string>) => async (_cik: string, accession: string) => xmls[accession] ?? null;
const XML = { "B-1": fixtureXml("synthetic_two_class_derivative.xml") };

describe("backfill of Table II convertible-class purchases", () => {
  it("lists the candidates, and a dry run writes nothing", async () => {
    const db = oldState();
    expect(candidateFilings(db).map((c) => c.accession)).toEqual(["B-1"]);
    const r = await backfillTable2Purchases(db, fetchOf(XML), { dryRun: true });
    expect(r.inserted).toEqual([{ accession: "B-1", issuerCik: ISSUER, filedAt: "2026-11-19", owner: "Vale Marcus", shares: "21", value: "14730000.1", securityClass: "Class A" }]);
    expect(db.prepare("SELECT count(*) FROM signal").pluck().get()).toBe(0);
    expect(db.prepare("SELECT count(*) FROM transaction_line WHERE convertible_buy = 1").pluck().get()).toBe(0);
  });

  it("inserts the signal as historical, scored, with the CEO role, and never queues a notification", async () => {
    const db = oldState();
    const r = await backfillTable2Purchases(db, fetchOf(XML));
    expect(r.inserted).toHaveLength(1);
    expect(db.prepare("SELECT issuer_cik, value, security_class, historical, source, score FROM signal").get()).toMatchObject({ issuer_cik: ISSUER, value: "14730000.1", security_class: "Class A", historical: 1, source: "watchlist" });
    expect(db.prepare("SELECT score FROM signal").pluck().get() as number).toBeGreaterThan(5);
    expect(db.prepare("SELECT role FROM reporting_owner").pluck().get()).toBe("CEO");
    expect(db.prepare("SELECT count(*) FROM transaction_line WHERE convertible_buy = 1").pluck().get()).toBe(2);
    expect(db.prepare("SELECT count(*) FROM notification_log").pluck().get()).toBe(0);
  });

  it("is idempotent: a second run inserts nothing and lists the owner as already having a signal (candidates are re-checked)", async () => {
    const db = oldState();
    await backfillTable2Purchases(db, fetchOf(XML));
    expect(candidateFilings(db)).toEqual([]); // the lines are marked now
    const again = await backfillTable2Purchases(db, fetchOf(XML));
    expect(again).toEqual({ candidates: 0, inserted: [], skipped: [] });
    expect(db.prepare("SELECT count(*) FROM signal").pluck().get()).toBe(1);
  });

  it("an owner who already has a signal in that filing is skipped and listed", async () => {
    const db = oldState();
    await backfillTable2Purchases(db, fetchOf(XML));
    db.prepare("UPDATE transaction_line SET convertible_buy = 0").run(); // candidate again, but the signal exists
    const r = await backfillTable2Purchases(db, fetchOf(XML), { dryRun: true });
    expect(r.inserted).toEqual([]);
    expect(r.skipped).toEqual([{ accession: "B-1", issuerCik: ISSUER, owner: "Vale Marcus", reason: "already_has_signal" }]);
  });

  it("filings with lines that still do not qualify (options, warrants) are skipped, and a failed fetch is reported", async () => {
    const db = oldState([["synthetic_two_class_not_purchases.xml", "B-2"]]);
    const none = await backfillTable2Purchases(db, fetchOf({ "B-2": fixtureXml("synthetic_two_class_not_purchases.xml") }));
    expect(none.inserted).toEqual([]);
    expect(none.skipped.map((s) => s.reason)).toEqual(["no_qualifying_lines"]);
    const failed = await backfillTable2Purchases(db, fetchOf({}));
    expect(failed.skipped.map((s) => s.reason)).toEqual(["fetch_failed"]);
    expect(db.prepare("SELECT count(*) FROM signal").pluck().get()).toBe(0);
  });
});
