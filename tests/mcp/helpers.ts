
import { stubConfigEnv } from "../env";
import { getDb } from "@/lib/db";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { readInvestorSeed, seedInvestors } from "@/lib/investors/seed";
import { storeTickerMap } from "@/lib/sec/ticker-map";
import { seedSample, seedSampleF13Filings, seedSampleSplitsFilings, seedSampleInvestorFilings, seedSamplePollRuns, seedSampleStakeFilings } from "@/lib/seed-sample";
import { seedDefaults } from "@/lib/signals/rules";

/** Seeds the in-memory database the route handlers open (DB_PATH=:memory:) with the sample data. */
export function seedRouteDb() {
  stubConfigEnv({ DB_PATH: ":memory:" });
  const db = getDb(":memory:");
  seedDefaults(db);
  seedSample(db, new Date().toISOString().slice(0, 10));
  seedSamplePollRuns(db, new Date());
  return db;
}

export const loopback = { host: "127.0.0.1:8500" };

export const req = (path: string, headers: Record<string, string> = loopback, method = "GET") =>
  new Request(`http://127.0.0.1:8500${path}`, { method, headers });

/** Like the sample stack's startup: the six sample investors, their 13D/13G and 13F, the watch-list signals, then the investor Form 4s. */
export async function seedInvestorRouteDb() {
  stubConfigEnv({ DB_PATH: ":memory:" });
  const db = getDb(":memory:");
  const today = new Date().toISOString().slice(0, 10);
  seedDefaults(db);
  storeTickerMap(db, readFileSync(join(process.cwd(), "tests", "fixtures", "sample", "company_tickers.json"), "utf8"), new Date());
  seedInvestors(db, readInvestorSeed(), new Date());
  seedSampleStakeFilings(db, today);
  seedSampleF13Filings(db, today);
  seedSampleSplitsFilings(db, today);
  seedSample(db, today);
  await seedSampleInvestorFilings(db, today, null);
  seedSamplePollRuns(db, new Date());
  return db;
}
