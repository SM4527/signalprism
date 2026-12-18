/**
 * Usage: npm run backfill:13f -- --period <YYYY-MM-DD> [--investor <slug>] [--refetch] [--dry-run]
 * Fetches the 13F-HR / 13F-HR/A / 13F-NT of one past quarter (a quarter end such as 2026-06-30) for each followed filer, applies them
 * oldest first, and rebuilds that period's positions. --refetch re-reads the information tables of filings already stored for
 * that period (reports any holdings difference instead of overwriting; adds the put/call and PRN rows 0.6.x skipped).
 * --dry-run does the reads and writes nothing. It never sends or queues a notification and never changes the current period.
 * One submissions request per filer, then the filing's documents (own limiter at 2 requests per second, leaving room for the
 * scheduler's 8). Run it inside the container like watch:add. Back up the database first.
 */
import { loadConfig } from "../src/lib/config.ts";
import { openDb } from "../src/lib/db.ts";
import { BackfillUsageError, backfillF13Period } from "../src/lib/investors/f13-backfill.ts";
import { SecClient, SecPaused } from "../src/lib/sec/client.ts";
import { RateLimiter } from "../src/lib/sec/limiter.ts";

const args = process.argv.slice(2);
const flag = (n: string) => args.includes(n);
const value = (n: string) => {
  const i = args.indexOf(n);
  return i >= 0 ? args[i + 1] : undefined;
};
const valueIdx = new Set(["--period", "--investor"].map((n) => args.indexOf(n) + 1).filter((i) => i > 0));
const unknown = args.filter((a, i) => !["--period", "--investor", "--refetch", "--dry-run"].includes(a) && !valueIdx.has(i));
const period = value("--period");
const slug = value("--investor");
const usage = () => {
  console.error("Usage: backfill-13f.ts --period <YYYY-MM-DD> [--investor <slug>] [--refetch] [--dry-run]");
  process.exit(2);
};
if (unknown.length || !period || period.startsWith("--") || (args.includes("--investor") && (!slug || slug.startsWith("--")))) usage();

const config = loadConfig();
if (config.DATA_MODE !== "live") {
  console.error("DATA_MODE is not live: nothing to fetch. (The sample stack makes no SEC requests.)");
  process.exit(1);
}
const db = openDb(config.DB_PATH);
const client = new SecClient({ userAgent: config.SEC_USER_AGENT!, limiter: new RateLimiter(2) });
const dryRun = flag("--dry-run");
console.log(`backfill:13f period ${period}${slug ? ` investor ${slug}` : ""}${flag("--refetch") ? " refetch" : ""}${dryRun ? " (dry run: reads only, nothing written)" : ""}`);
try {
  const c = await backfillF13Period(
    db, client, { dataUrl: config.SEC_DATA_URL, archivesUrl: config.SEC_ARCHIVES_URL },
    { period: period!, investorSlug: slug, refetch: flag("--refetch"), dryRun }, new Date(), (l) => console.log(l),
  );
  console.log(
    `done: ${c.filers} filer${c.filers === 1 ? "" : "s"}, ${c.stored} ${dryRun ? "would be stored" : "stored"}, ${c.alreadyStored} already stored, ` +
      `${c.notOnList} not on list, ${c.rowsAdded} rows ${dryRun ? "would be added" : "added"}, ${c.newHoldingsApplied} NEW HOLDINGS ${dryRun ? "would be applied" : "applied"}, ${c.differences} with holdings differences, ${c.errors} errors; ${client.requests} requests`,
  );
  process.exit(c.errors > 0 || c.differences > 0 ? 1 : 0);
} catch (e) {
  if (e instanceof BackfillUsageError) {
    console.error(e.message);
    process.exit(2);
  }
  if (e instanceof SecPaused) {
    console.error(`SEC access is paused until ${new Date(e.until).toISOString()}; nothing more was fetched.`);
    process.exit(1);
  }
  console.error(`failed: ${e instanceof Error ? e.name : "error"}`);
  process.exit(1);
}
