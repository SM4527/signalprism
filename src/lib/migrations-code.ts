import type Database from "better-sqlite3";
import { D } from "./enrich/metric.ts";
import { refreshAllF13 } from "./investors/f13-changes.ts";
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
  // 0030 and 0031 add columns that the recompute reads and writes; the one full pass (positions, statuses, changes, latest flags)
  // runs in 0032's step, once every column exists. The recompute only reads and writes the f13_* tables: it sends nothing.
  // 0032: stored NEW HOLDINGS that already have rows are applied (none are expected: B2 never stored their rows; `backfill:13f
  // --refetch` fetches them), then everything is rebuilt. Periods that are complete are recorded as `completed_via = 'migration'`.
  "0032_f13_status.sql": (db) => {
    db.prepare(
      `UPDATE f13_filing SET applied = 1 WHERE applied = 0 AND amendment_type = 'NEW HOLDINGS' AND EXISTS (SELECT 1 FROM f13_holding h WHERE h.f13_filing_id = f13_filing.id)`,
    ).run();
    refreshAllF13(db, { via: "migration" });
  },
};
