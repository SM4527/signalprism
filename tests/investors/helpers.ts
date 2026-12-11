import { readFileSync } from "node:fs";
import { join } from "node:path";
import { openDb } from "@/lib/db";
import { ingestFiling, type IngestInput } from "@/lib/ingest";
import { seedInvestors, type InvestorSeed } from "@/lib/investors/seed";
import { seedDefaults } from "@/lib/signals/rules";
import { fixtureXml } from "../sec/fixtures";

export const ACTIVIST_CIK = "0009999001";
export const SMPLX_CIK = "0009700009";

export const SAMPLE_ACTIVIST: InvestorSeed = {
  slug: "sample-activist",
  displayName: "Sample Activist LP (synthetic)",
  style: "activist",
  filers: [{ cik: ACTIVIST_CIK, label: "Sample Activist LP" }],
  enabled: true,
  excludeTickers: ["SMPLX"],
};

export const NOW = new Date("2026-11-26T15:00:00Z");

/** A database with the default rule, SMPLX in the ticker map, and the sample-activist investor (its exclusion resolved). */
export function setupInvestorDb(seeds: InvestorSeed[] = [SAMPLE_ACTIVIST]) {
  const db = openDb(":memory:");
  seedDefaults(db);
  db.prepare("INSERT INTO ticker_map (ticker, cik, name, updated_at) VALUES ('SMPLX', ?, 'Simplex Holdings Inc', 't')").run(SMPLX_CIK);
  seedInvestors(db, seeds, NOW);
  return db;
}
export type Db = ReturnType<typeof setupInvestorDb>;

export const investorId = (db: Db, slug = "sample-activist") => db.prepare("SELECT id FROM investor WHERE slug = ?").pluck().get(slug) as number;

/** Ingest an investor fixture as a filer-list Form 4 on the filing day (so it is live, not historical by age). */
export function ingestInvestor(db: Db, file: string, accession: string, filedAt: string, extra: Partial<IngestInput> = {}) {
  return ingestFiling(
    db,
    { accession, filedAt, issuerCik: ACTIVIST_CIK, fromFilerCik: ACTIVIST_CIK, xml: fixtureXml(file), ...extra },
    { now: new Date(`${filedAt}T15:00:00Z`) },
  );
}

export const notifications = (db: Db) =>
  db.prepare("SELECT kind, rule_id, signal_id, dedup_key, status, priority, payload_json FROM notification_log ORDER BY id").all() as {
    kind: string; rule_id: number | null; signal_id: number | null; dedup_key: string; status: string; priority: number; payload_json: string;
  }[];

/** A 13F fixture document (`primary_doc.xml` or `infotable.xml`) from `tests/fixtures/f13/<dir>/`. */
export function f13Xml(dir: string, file: "primary_doc.xml" | "infotable.xml"): string {
  return readFileSync(join(process.cwd(), "tests", "fixtures", "f13", dir, file), "utf8");
}
