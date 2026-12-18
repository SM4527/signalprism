import type Database from "better-sqlite3";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { normalizeTicker } from "../sec/ticker.ts";
import { recomputeF13Changes } from "./f13-changes.ts";
import { padCik } from "./match.ts";

export const SAMPLE_INVESTORS_PATH = join(process.cwd(), "config", "investors.sample.json");

const seedSchema = z.array(
  z.object({
    slug: z.string().min(1),
    displayName: z.string().min(1),
    style: z.string().nullish(),
    filers: z.array(z.object({ cik: z.string().regex(/^\d{1,10}$/), label: z.string().nullish() })).min(1),
    enabled: z.boolean().default(true),
    excludeTickers: z.array(z.string()).default([]),
  }),
);
export type InvestorSeed = z.infer<typeof seedSchema>[number];

/** Read a seed file; throws on a surprise shape. */
export function readInvestorSeed(path = SAMPLE_INVESTORS_PATH): InvestorSeed[] {
  return seedSchema.parse(JSON.parse(readFileSync(path, "utf8")));
}

/**
 * Upsert investors and their filers (idempotent), then resolve the excluded tickers. The sample stack calls this with
 * `config/investors.sample.json`; the personal stack never loads a committed file. Returns the investors seeded.
 */
export function seedInvestors(db: Database.Database, seeds: InvestorSeed[], now: Date): number {
  db.transaction(() => {
    for (const s of seeds) {
      db.prepare(
        `INSERT INTO investor (slug, display_name, style, enabled, created_at) VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (slug) DO UPDATE SET display_name = excluded.display_name, style = excluded.style, enabled = excluded.enabled`,
      ).run(s.slug, s.displayName, s.style ?? null, +s.enabled, now.toISOString());
      const id = db.prepare("SELECT id FROM investor WHERE slug = ?").pluck().get(s.slug) as number;
      for (const f of s.filers) {
        db.prepare(
          `INSERT INTO investor_filer (investor_id, filer_cik, label) VALUES (?, ?, ?)
           ON CONFLICT (filer_cik) DO UPDATE SET label = excluded.label WHERE investor_id = excluded.investor_id`,
        ).run(id, padCik(f.cik), f.label ?? null);
      }
      for (const t of s.excludeTickers) {
        const value = normalizeTicker(t, "") ?? t.trim().toUpperCase();
        if (!isResolvedOrListed(db, id, value)) {
          db.prepare("INSERT OR IGNORE INTO investor_exclusion_unresolved (investor_id, source_value, created_at) VALUES (?, ?, ?)").run(id, value, now.toISOString());
        }
      }
    }
  })();
  resolveExclusions(db, now);
  return seeds.length;
}

const isResolvedOrListed = (db: Database.Database, investorId: number, ticker: string) =>
  !!db.prepare("SELECT 1 FROM investor_excluded_issuer WHERE investor_id = ? AND source_value = ? AND added_by = 'ticker'").get(investorId, ticker);

/**
 * Move each unresolved exclusion that `ticker_map` (company_tickers.json) now knows to `investor_excluded_issuer`
 * (`added_by = 'ticker'`); a ticker missing from the map falls back to a followed issuer's own ticker (`company`, from its filing). One that does not resolve stays listed as unresolved, never dropped. Run after seeding and
 * after every ticker-map refresh. Returns the number resolved.
 */
export function resolveExclusions(db: Database.Database, now: Date): number {
  const rows = db.prepare("SELECT investor_id, source_value FROM investor_exclusion_unresolved").all() as { investor_id: number; source_value: string }[];
  let resolved = 0;
  const touched = new Set<number>();
  db.transaction(() => {
    for (const r of rows) {
      let cik = db.prepare("SELECT cik FROM ticker_map WHERE ticker = ?").pluck().get(r.source_value) as string | undefined;
      let by = "ticker";
      // A followed issuer the SEC ticker list does not know (or no longer lists) still has the ticker from its own filing.
      cik ??= db.prepare("SELECT cik FROM company WHERE ticker = ? AND ticker != cik AND in_followed = 1").pluck().get(r.source_value) as string | undefined;
      if (!cik && looksLikeCusip(r.source_value)) {
        cik = db.prepare("SELECT issuer_cik FROM cusip_map WHERE cusip6 = ?").pluck().get(r.source_value.slice(0, 6)) as string | undefined;
        by = "cusip";
      }
      if (!cik) continue;
      db.prepare(
        `INSERT OR IGNORE INTO investor_excluded_issuer (investor_id, issuer_cik, added_by, source_value, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      ).run(r.investor_id, cik, by, r.source_value, now.toISOString());
      db.prepare("DELETE FROM investor_exclusion_unresolved WHERE investor_id = ? AND source_value = ?").run(r.investor_id, r.source_value);
      resolved++;
      touched.add(r.investor_id);
    }
    for (const id of touched) recomputeF13Changes(db, id); // `excluded` and `in_summary` follow the list
  })();
  return resolved;
}

/** A 6- or 9-character CUSIP: letters and digits with at least one digit (a ticker is letters, at most 5 or so). */
export const looksLikeCusip = (v: string): boolean => /^[0-9A-Z]{6}([0-9A-Z]{3})?$/.test(v) && /\d/.test(v);
