/**
 * Usage: npm run fill:returns -- [--dry-run] [--limit N] [--max-new-tickers N] [--ticker X] [--recompute]
 * Fills returns after filing (price return 30 and 90 days after each filing, against the benchmark) for every
 * eligible signal, with the configured price provider and the normal rules: one request per ticker per day, the
 * hourly and daily guards, the cool-down. Most signals first, so the score check gets data fastest.
 *   --dry-run          counts by status and ticker, the requests and new monthly tickers it would use. No request, no lock.
 *   --limit N          at most N tickers (the benchmark is extra).
 *   --max-new-tickers  at most N tickers new to the provider this month. The default leaves 100 of Tiingo's 500 unused.
 *   --ticker X         only X.
 *   --recompute        reprocesses every row (ok and every unavailable reason, not_found included) under current rules.
 * Idempotent: a rerun makes no request for a ticker already fetched today. It stops cleanly on a guard, the reserve or
 * the time budget and prints where to resume. It shares a run lock with the daily job: while that runs, this exits 1.
 * Run it inside the container like enrich-missing. It never runs against another stack than the one you start it in.
 */
import { loadConfig } from "../src/lib/config.ts";
import { openDb } from "../src/lib/db.ts";
import { buildPriceProvider } from "../src/lib/enrich/providers.ts";
import { defaultNewTickerBudget, formatPlan, formatReport, planFill, runFill } from "../src/lib/returns/fill.ts";

const USAGE = "Usage: fill-returns.ts [--dry-run] [--limit N] [--max-new-tickers N] [--ticker X] [--recompute]   (N a positive whole number)";
const fail = (msg: string): never => {
  console.error(msg);
  process.exit(2);
};

const args = process.argv.slice(2);
const flags = new Set(["--dry-run", "--recompute"]);
const valued = new Set(["--limit", "--max-new-tickers", "--ticker"]);
const opts = new Map<string, string>();
const seen = new Set<string>();
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (seen.has(a)) fail(USAGE);
  seen.add(a);
  if (flags.has(a)) continue;
  const v = args[i + 1];
  if (!valued.has(a) || v === undefined || v.startsWith("--")) fail(USAGE);
  opts.set(a, v);
  i++;
}
const whole = (name: string): number | undefined => {
  const v = opts.get(name);
  if (v === undefined) return undefined;
  const n = Number(v);
  return /^[1-9]\d*$/.test(v) && Number.isSafeInteger(n) ? n : fail(USAGE);
};
const limit = whole("--limit");
const requestedNew = whole("--max-new-tickers");
const onlyTicker = opts.get("--ticker");
const dryRun = seen.has("--dry-run");
const recompute = seen.has("--recompute");

const config = loadConfig();
const db = openDb(config.DB_PATH);
const now = new Date();
const { provider, note } = buildPriceProvider(config, now, db);
if (!provider) {
  console.error(`No price provider: ${note ?? "not configured"}`);
  process.exit(1);
}
const common = { now, horizons: config.RETURN_HORIZONS, benchmark: config.RETURN_BENCHMARK, limit, onlyTicker, recompute };

try {
  if (dryRun) {
    for (const line of formatPlan(planFill(db, provider, { ...common, maxNewTickers: requestedNew }))) console.log(line);
    process.exit(0);
  }
  const report = await runFill(db, provider, "script", {
    ...common,
    budgetMs: 24 * 3_600_000,
    maxNewTickers: defaultNewTickerBudget(db, provider, now, requestedNew),
    log: console.log,
  });
  for (const line of formatReport(report)) console.log(line);
  process.exit(report.skippedLock ? 1 : report.stopped === "done" ? 0 : 1);
} catch (e) {
  console.error(e instanceof Error ? e.name : "failed");
  process.exit(1);
}
