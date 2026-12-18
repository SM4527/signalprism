/**
 * Usage: npm run f13:summary -- --investor <slug> --period <YYYY-MM-DD> [--dry-run]
 * Prints the exact title and body of an investor's 13F quarter summary for any stored period, and whether the send gate would allow
 * it now and why not. Read only: the database is opened read-only and the script has no way to send or queue a notification (there
 * is no --send option). --dry-run is accepted for symmetry and changes nothing. Run it against the sample stack's database; the
 * personal stack's is for the user to run.
 */
import Database from "better-sqlite3";
import { loadConfig } from "../src/lib/config.ts";
import { SummaryReportError, summaryReport } from "../src/lib/investors/f13-summary-report.ts";

const args = process.argv.slice(2);
const value = (n: string) => {
  const i = args.indexOf(n);
  return i >= 0 ? args[i + 1] : undefined;
};
const valueIdx = new Set(["--period", "--investor"].map((n) => args.indexOf(n) + 1).filter((i) => i > 0));
const unknown = args.filter((a, i) => !["--period", "--investor", "--dry-run"].includes(a) && !valueIdx.has(i));
const period = value("--period");
const slug = value("--investor");
if (unknown.length || !period || !slug || period.startsWith("--") || slug.startsWith("--") || !/^\d{4}-\d{2}-\d{2}$/.test(period)) {
  console.error("Usage: f13-summary.ts --investor <slug> --period <YYYY-MM-DD> [--dry-run]   (read only; there is no --send)");
  process.exit(2);
}

const config = loadConfig();
const db = new Database(config.DB_PATH, { readonly: true, fileMustExist: true });
try {
  for (const line of summaryReport(db, slug, period, new Date(), config.DATA_MODE !== "live")) console.log(line);
} catch (e) {
  if (e instanceof SummaryReportError) {
    console.error(e.message);
    process.exit(2);
  }
  console.error(`failed: ${e instanceof Error ? e.name : "error"}`);
  process.exit(1);
}
