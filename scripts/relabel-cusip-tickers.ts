/**
 * Usage: npm run relabel:cusip -- [--dry-run]
 * One-off for 0.6.1: recomputes the ticker of every non-manual cusip_map row (source name or 13dg) with the exchange-listed
 * ranking (TSM over TSMWF, GOOG over GOOGL). Manual pins and overrides are left alone. Idempotent. --dry-run lists the changes.
 * Needs the ticker map and ticker_exchange to be loaded (the app does that at start). No network, no SEC request.
 */
import { loadConfig } from "../src/lib/config.ts";
import { openDb } from "../src/lib/db.ts";
import { relabelCusipTickers } from "../src/lib/investors/label.ts";

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
if (args.some((a) => a !== "--dry-run")) {
  console.error("Usage: relabel-cusip-tickers.ts [--dry-run]");
  process.exit(2);
}
const db = openDb(loadConfig().DB_PATH);
const changes = relabelCusipTickers(db, new Date(), dryRun);
for (const c of changes) console.log(`${c.cusip6} (${c.source}): ${c.from ?? "none"} -> ${c.to}`);
console.log(`${dryRun ? "would change" : "changed"} ${changes.length} cusip_map ticker${changes.length === 1 ? "" : "s"}; manual rows untouched`);
