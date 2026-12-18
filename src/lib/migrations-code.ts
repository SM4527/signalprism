import type Database from "better-sqlite3";
import { D } from "./enrich/metric.ts";
import { refreshAllF13 } from "./investors/f13-changes.ts";
import { recomputeAllF13Positions } from "./investors/f13-positions.ts";
import { recomputeStakeChains } from "./investors/stake-chain.ts";

const RATIO_COLUMNS = ["pe_ttm", "pe_at_insider_price", "pb", "pct_vs_dma", "pos_52w"] as const;

/** Rewrite the stored ratio and percentage strings of `enrichment` with exactly 4 decimals. NULLs and anything not a decimal stay as they are. */
export function normalizeRatioStrings(db: Database.Database): number {
  let changed = 0;
  db.transaction(() => {
    for (const col of RATIO_COLUMNS) {
      const rows = db.prepare(`SELECT id, ${col} AS v FROM enrichment WHERE ${col} IS NOT NULL`).all() as { id: number; v: string }[];
      const set = db.prepare(`UPDATE enrichment SET ${col} = ? WHERE id = ?`);
      for (const r of rows) {
        let fixed: string;
        try {
          fixed = new D(r.v).toFixed(4);
        } catch {
          continue;
        }
        if (fixed !== r.v) {
          set.run(fixed, r.id);
          changed++;
        }
      }
    }
  })();
  return changed;
}

/** Code that runs in the migration's transaction, right after its SQL file, keyed by file name. */
export const AFTER_MIGRATION: Record<string, (db: Database.Database) => void> = {
  "0015_enrichment_ratio_4dp.sql": (db) => void normalizeRatioStrings(db),
  "0025_stake_prev_same_filer.sql": (db) => void recomputeStakeChains(db),
  "0029_stake_chain_persons.sql": (db) => void recomputeStakeChains(db),
  // Existing 13Fs get their f13_position / f13_period rows. Recompute only reads and writes those two tables: it sends nothing.
  "0030_f13_retention.sql": (db) => recomputeAllF13Positions(db),
  // 0031 adds f13_change.note and f13_period.flags_json, which the diff writes, so the full recompute (positions + changes)
  // runs here and not in 0030's step (that one runs before these columns exist on a database upgrading from 0029).
  "0031_f13_change_notes.sql": (db) => refreshAllF13(db),
};
