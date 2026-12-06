import type Database from "better-sqlite3";
import type { PriceProvider } from "../enrich/price-provider.ts";
import { runFill, type FillReport } from "./fill.ts";

/**
 * Sample stack only: compute returns for the seeded signals from the mock price series (no network, no provider
 * key). The sample has no scheduler, so this is its one fill, run at startup after the signals and enrichment.
 */
export function seedSampleReturns(db: Database.Database, provider: PriceProvider, now: Date, horizons: number[], benchmark: string): Promise<FillReport> {
  // Through runFill so the sample's Status page shows a real last run (kind script, the real counts).
  return runFill(db, provider, "script", { now, horizons, benchmark, budgetMs: 60_000, maxNewTickers: null });
}
