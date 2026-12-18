import { expect, it } from "vitest";
import { openDb } from "@/lib/db";
import { isExcluded } from "@/lib/investors/excluded";
import { readInvestorSeed, resolveExclusions, seedInvestors } from "@/lib/investors/seed";
import { NOW, SAMPLE_ACTIVIST, SMPLX_CIK, investorId, setupInvestorDb } from "./helpers";

it("reads config/investors.sample.json unchanged", () => {
  const seeds = readInvestorSeed();
  expect(seeds.map((s) => s.slug)).toEqual(["pershing-square", "icahn", "tci", "abrams", "sample-activist", "sample-splits"]); // sample-splits: B5b
  expect(seeds.find((s) => s.slug === "icahn")!.excludeTickers).toEqual(["IEP", "CVI", "UAN"]);
});

it("seeds investors and filers idempotently", () => {
  const db = setupInvestorDb();
  seedInvestors(db, [SAMPLE_ACTIVIST], NOW);
  expect(db.prepare("SELECT count(*) FROM investor").pluck().get()).toBe(1);
  expect(db.prepare("SELECT filer_cik FROM investor_filer").pluck().all()).toEqual(["0009999001"]);
  expect(db.prepare("SELECT count(*) FROM investor_excluded_issuer").pluck().get()).toBe(1);
});

it("resolves excludeTickers to the issuer CIK through ticker_map", () => {
  const db = setupInvestorDb();
  const id = investorId(db);
  expect(db.prepare("SELECT issuer_cik, added_by, source_value FROM investor_excluded_issuer WHERE investor_id = ?").get(id)).toEqual({
    issuer_cik: SMPLX_CIK, added_by: "ticker", source_value: "SMPLX",
  });
  expect(db.prepare("SELECT count(*) FROM investor_exclusion_unresolved").pluck().get()).toBe(0);
});

it("an unresolved entry is listed, never dropped, and resolves after the ticker map loads", () => {
  const db = openDb(":memory:");
  seedInvestors(db, [{ ...SAMPLE_ACTIVIST, excludeTickers: ["SMPLX", "NOPE"] }], NOW); // ticker_map is empty
  const id = investorId(db);
  expect(db.prepare("SELECT source_value FROM investor_exclusion_unresolved ORDER BY source_value").pluck().all()).toEqual(["NOPE", "SMPLX"]);
  expect(isExcluded(db, id, SMPLX_CIK)).toBe(false);

  db.prepare("INSERT INTO ticker_map (ticker, cik, name, updated_at) VALUES ('SMPLX', ?, 'Simplex', 't')").run(SMPLX_CIK);
  expect(resolveExclusions(db, NOW)).toBe(1);
  expect(isExcluded(db, id, SMPLX_CIK)).toBe(true);
  expect(db.prepare("SELECT source_value FROM investor_exclusion_unresolved").pluck().all()).toEqual(["NOPE"]);
  // A re-seed does not bring the resolved one back.
  seedInvestors(db, [{ ...SAMPLE_ACTIVIST, excludeTickers: ["SMPLX", "NOPE"] }], NOW);
  expect(db.prepare("SELECT source_value FROM investor_exclusion_unresolved").pluck().all()).toEqual(["NOPE"]);
});

it("an exclusion applies only to its own investor", () => {
  const db = setupInvestorDb([SAMPLE_ACTIVIST, { slug: "other", displayName: "Other", filers: [{ cik: "0009999050" }], enabled: true, excludeTickers: [] }]);
  expect(isExcluded(db, investorId(db), SMPLX_CIK)).toBe(true);
  expect(isExcluded(db, investorId(db, "other"), SMPLX_CIK)).toBe(false);
});
