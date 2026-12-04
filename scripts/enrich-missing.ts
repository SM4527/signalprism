/**
 * Usage: npm run enrich:missing -- [--dry-run] [--limit N]
 *        npm run enrich:missing -- --refresh-fundamentals <TICKER|all> [--dry-run]
 * Enriches live signals that have no enrichment row (newest first, default 25) with the configured providers and the
 * normal rules: price window, SEC and price guards, 30-minute cool-down, SEC pause. --dry-run lists what it would do
 * and the estimated SEC and price requests, from the database alone (no network). Run it inside the container like
 * watch:add: `docker compose ... exec app node scripts/enrich-missing.ts --dry-run`.
 * --refresh-fundamentals recomputes only the fundamentals half of existing non-plan rows under the current rules, from
 * the facts cache (companyfacts is fetched again only for an issuer whose cache is due); stored price fields and as_of
 * stay as they are.
 * It runs in its own process, so its SEC limiter is its own: 2 requests per second, leaving room for the scheduler's 8.
 */
import { loadConfig } from "../src/lib/config.ts";
import { openDb } from "../src/lib/db.ts";
import {
  DEFAULT_LIMIT, countMissing, formatPlan, formatRefreshPlan, formatRefreshReport, formatReport, planEnrichMissing, planRefreshFundamentals,
  runEnrichMissing, runRefreshFundamentals,
} from "../src/lib/enrich/enrich-missing.ts";
import { buildEnricher } from "../src/lib/enrich/providers.ts";
import { SecClient } from "../src/lib/sec/client.ts";
import { RateLimiter } from "../src/lib/sec/limiter.ts";

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const at = args.indexOf("--limit");
const rf = args.indexOf("--refresh-fundamentals");
const refreshTicker = rf >= 0 ? args[rf + 1] : undefined;
const limit = at >= 0 ? Number(args[at + 1]) : DEFAULT_LIMIT;
const valueIdx = new Set([at >= 0 ? at + 1 : -1, rf >= 0 ? rf + 1 : -1]);
const unknown = args.filter((a, i) => a !== "--dry-run" && a !== "--limit" && a !== "--refresh-fundamentals" && !valueIdx.has(i));
const usage = () => {
  console.error("Usage: enrich-missing.ts [--dry-run] [--limit N]   (N a positive whole number, default 25)\n       enrich-missing.ts --refresh-fundamentals <TICKER|all> [--dry-run]");
  process.exit(2);
};
if (!Number.isInteger(limit) || limit < 1 || unknown.length) usage();
if (rf >= 0 && (!refreshTicker || refreshTicker.startsWith("--") || at >= 0)) usage();

const config = loadConfig();
if (!config.ENRICH_ENABLED) {
  console.error("ENRICH_ENABLED is false; nothing to do.");
  process.exit(1);
}
const db = openDb(config.DB_PATH);
const now = new Date();
const client = config.DATA_MODE === "live" ? new SecClient({ userAgent: config.SEC_USER_AGENT!, limiter: new RateLimiter(2) }) : null;
const enricher = buildEnricher(db, config, client, config.SEC_DATA_URL, now)!;

if (refreshTicker) {
  if (dryRun) {
    for (const line of formatRefreshPlan(planRefreshFundamentals(db, enricher, now, refreshTicker), refreshTicker)) console.log(line);
    process.exit(0);
  }
  try {
    const report = await runRefreshFundamentals(db, enricher, now, refreshTicker);
    for (const line of formatRefreshReport(report)) console.log(line);
    process.exit(report.pausedUntil ? 1 : 0);
  } catch (e) {
    console.error(e instanceof Error ? e.message : "failed");
    process.exit(1);
  }
}
if (dryRun) {
  for (const line of formatPlan(planEnrichMissing(db, enricher, now, limit), countMissing(db), enricher.planSignalCount())) console.log(line);
  process.exit(0);
}
try {
  const report = await runEnrichMissing(db, enricher, now, limit, console.log);
  for (const line of formatReport(report)) console.log(line);
  process.exit(report.pausedUntil ? 1 : 0);
} catch (e) {
  console.error(e instanceof Error ? e.message : "failed");
  process.exit(1);
}
