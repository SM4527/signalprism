/**
 * Usage: npm run enrich:missing -- [--dry-run] [--limit N]
 * Enriches live signals that have no enrichment row (newest first, default 25) with the configured providers and the
 * normal rules: price window, SEC and price guards, 30-minute cool-down, SEC pause. --dry-run lists what it would do
 * and the estimated SEC and price requests, from the database alone (no network). Run it inside the container like
 * watch:add: `docker compose ... exec app node scripts/enrich-missing.ts --dry-run`.
 * It runs in its own process, so its SEC limiter is its own: 2 requests per second, leaving room for the scheduler's 8.
 */
import { loadConfig } from "../src/lib/config.ts";
import { openDb } from "../src/lib/db.ts";
import { DEFAULT_LIMIT, formatPlan, formatReport, planEnrichMissing, runEnrichMissing } from "../src/lib/enrich/enrich-missing.ts";
import { buildEnricher } from "../src/lib/enrich/providers.ts";
import { SecClient } from "../src/lib/sec/client.ts";
import { RateLimiter } from "../src/lib/sec/limiter.ts";

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const at = args.indexOf("--limit");
const limit = at >= 0 ? Number(args[at + 1]) : DEFAULT_LIMIT;
const unknown = args.filter((a, i) => a !== "--dry-run" && a !== "--limit" && !(i === at + 1 && at >= 0));
if (!Number.isInteger(limit) || limit < 1 || unknown.length) {
  console.error("Usage: enrich-missing.ts [--dry-run] [--limit N]   (N a positive whole number, default 25)");
  process.exit(2);
}

const config = loadConfig();
if (!config.ENRICH_ENABLED) {
  console.error("ENRICH_ENABLED is false; nothing to do.");
  process.exit(1);
}
const db = openDb(config.DB_PATH);
const now = new Date();
const client = config.DATA_MODE === "live" ? new SecClient({ userAgent: config.SEC_USER_AGENT!, limiter: new RateLimiter(2) }) : null;
const enricher = buildEnricher(db, config, client, config.SEC_DATA_URL, now)!;

if (dryRun) {
  const total = db
    .prepare("SELECT count(*) FROM signal s WHERE s.superseded_by_filing_id IS NULL AND NOT EXISTS (SELECT 1 FROM enrichment e WHERE e.signal_id = s.id)")
    .pluck()
    .get() as number;
  for (const line of formatPlan(planEnrichMissing(db, enricher, now, limit), total)) console.log(line);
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
