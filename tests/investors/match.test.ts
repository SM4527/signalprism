import { expect, it } from "vitest";
import { upsertCompany } from "@/lib/store/companies";
import { fixtureXml } from "../sec/fixtures";
import { ingestFiling } from "@/lib/ingest";
import { ingestInvestor, investorId, setupInvestorDb } from "./helpers";

const signals = (db: ReturnType<typeof setupInvestorDb>) =>
  db.prepare("SELECT s.investor_id, s.source, o.owner_name, o.role FROM signal s JOIN reporting_owner o ON o.id = s.owner_id ORDER BY s.id").all() as {
    investor_id: number | null; source: string; owner_name: string; role: string;
  }[];

it("a filing whose owner CIK is a followed filer gets investor_id and source 'investor' at an unwatched issuer", () => {
  const db = setupInvestorDb();
  ingestInvestor(db, "synthetic_investor_buy_large.xml", "I-1", "2026-11-19");
  expect(signals(db)).toEqual([{ investor_id: investorId(db), source: "investor", owner_name: "Sample Activist LP", role: "HOLDER_10PCT" }]);
});

it("records the issuer as followed, not on the watch list, and never polls it", () => {
  const db = setupInvestorDb();
  ingestInvestor(db, "synthetic_investor_buy_large.xml", "I-1", "2026-11-19");
  expect(db.prepare("SELECT ticker, name, active, in_followed, in_direct, in_funds, in_manual FROM company WHERE cik = '0009700001'").get()).toEqual({
    ticker: "IRWP", name: "IRONWOOD PACKAGING INC", active: 0, in_followed: 1, in_direct: 0, in_funds: 0, in_manual: 0,
  });
});

it("a joint group counts once: both owners' signals carry the investor, found through either CIK", () => {
  const db = setupInvestorDb();
  ingestInvestor(db, "synthetic_investor_joint.xml", "I-J", "2026-11-19");
  const s = signals(db);
  expect(s.map((r) => r.owner_name)).toEqual(["Sample Activist LP", "Sample Activist GP LLC"]);
  expect(new Set(s.map((r) => r.investor_id))).toEqual(new Set([investorId(db)]));
});

it("matches through a reporting owner that is not the first listed (the GP alone is the followed filer)", () => {
  const db = setupInvestorDb([{ slug: "gp-only", displayName: "GP Only", filers: [{ cik: "0009999002" }], enabled: true, excludeTickers: [] }]);
  ingestInvestor(db, "synthetic_investor_joint.xml", "I-J", "2026-11-19");
  expect(new Set(signals(db).map((r) => r.investor_id))).toEqual(new Set([investorId(db, "gp-only")]));
});

it("a filing nobody follows has no investor and stays 'watchlist'", () => {
  const db = setupInvestorDb();
  ingestFiling(db, { accession: "W-1", filedAt: "2026-11-06", issuerCik: "0009000001", xml: fixtureXml("synthetic_ceo_multi_p.xml") }, { now: new Date("2026-11-06T15:00:00Z") });
  expect(signals(db)).toEqual([{ investor_id: null, source: "watchlist", owner_name: "Rivera Dana", role: "CEO" }]);
  expect(db.prepare("SELECT count(*) FROM company WHERE in_followed = 1").pluck().get()).toBe(0);
});

it("at a watch-list issuer the signal keeps source 'watchlist' but still carries the investor, and the row stays active", () => {
  const db = setupInvestorDb();
  upsertCompany(db, { cik: "0009700001", ticker: "IRWP", name: "Ironwood", source: "in_manual" }, "2026-11-01");
  ingestInvestor(db, "synthetic_investor_buy_large.xml", "I-1", "2026-11-19");
  expect(signals(db)[0]).toMatchObject({ investor_id: investorId(db), source: "watchlist" });
  expect(db.prepare("SELECT active, in_followed, in_manual FROM company WHERE cik = '0009700001'").get()).toEqual({ active: 1, in_followed: 1, in_manual: 1 });
});

it("the same filing reached through the issuer path matches the same way", () => {
  const db = setupInvestorDb();
  ingestFiling(db, { accession: "I-1", filedAt: "2026-11-19", issuerCik: "0009700001", xml: fixtureXml("synthetic_investor_buy_large.xml") }, { now: new Date("2026-11-19T15:00:00Z") });
  expect(signals(db)[0]).toMatchObject({ investor_id: investorId(db), source: "investor" });
});

it("a parse error from the filer path goes to filer_parse_error, not filing", () => {
  const db = setupInvestorDb();
  ingestInvestor(db, "synthetic_malformed.xml", "I-BAD", "2026-11-19");
  expect(db.prepare("SELECT count(*) FROM filing").pluck().get()).toBe(0);
  expect(db.prepare("SELECT accession_no, filer_cik, investor_id FROM filer_parse_error").get()).toEqual({
    accession_no: "I-BAD", filer_cik: "0009999001", investor_id: investorId(db),
  });
});
