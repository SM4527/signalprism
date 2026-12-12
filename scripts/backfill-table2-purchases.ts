/**
 * Usage: npm run backfill:table2 -- [--dry-run] [--limit N] [--accession <accession>]
 * One-off for 0.6.1: Table II purchases of a convertible class (such as Berkshire Class A) stored as audit lines before the
 * parser counted them. Re-fetches only the affected filings through the SEC client (SEC_USER_AGENT from the environment;
 * one submissions request per issuer, one request per filing) and inserts the signals they now make. A backfilled signal never
 * pushes, whatever its age. Idempotent: a filing whose owner already has a signal is listed as skipped. --dry-run lists what it
 * would insert and what it skips; it writes nothing (the fetches that evaluate the candidates are read-only GETs).
 * Only filings still in the issuer's recent submissions list can be re-fetched; older ones are listed as fetch_failed.
 * Run it inside the container like watch:add. Never run it against a stack you have not backed up.
 */
import { loadConfig } from "../src/lib/config.ts";
import { openDb } from "../src/lib/db.ts";
import { SecClient } from "../src/lib/sec/client.ts";
import { form4Entries, form4Url, submissionsUrl } from "../src/lib/sec/submissions.ts";
import { backfillTable2Purchases, candidateFilings } from "../src/lib/signals/table2-backfill.ts";

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const at = args.indexOf("--limit");
const ac = args.indexOf("--accession");
const limit = at >= 0 ? Number(args[at + 1]) : undefined;
const accession = ac >= 0 ? args[ac + 1] : undefined;
const valueIdx = new Set([at >= 0 ? at + 1 : -1, ac >= 0 ? ac + 1 : -1]);
const unknown = args.filter((a, i) => a !== "--dry-run" && a !== "--limit" && a !== "--accession" && !valueIdx.has(i));
if (unknown.length || (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) || (ac >= 0 && (!accession || accession.startsWith("--")))) {
  console.error("Usage: backfill-table2-purchases.ts [--dry-run] [--limit N] [--accession <accession>]");
  process.exit(2);
}

const config = loadConfig();
if (config.DATA_MODE !== "live") {
  console.error("DATA_MODE is not live: nothing to fetch. (The sample stack makes no SEC requests.)");
  process.exit(1);
}
const db = openDb(config.DB_PATH);
const candidates = candidateFilings(db, accession);
console.log(`${candidates.length} filing${candidates.length === 1 ? "" : "s"} with a stored Table II P line to re-check${dryRun ? " (dry run)" : ""}`);
if (candidates.length === 0) process.exit(0);

const client = new SecClient({ userAgent: config.SEC_USER_AGENT! });
const submissions = new Map<string, ReturnType<typeof form4Entries>>();
const fetchXml = async (issuerCik: string, acc: string): Promise<string | null> => {
  let entries = submissions.get(issuerCik);
  if (!entries) {
    entries = form4Entries(await client.get(submissionsUrl(config.SEC_DATA_URL, issuerCik)), "1900-01-01");
    submissions.set(issuerCik, entries);
  }
  const entry = entries.find((e) => e.accession === acc);
  return entry?.doc ? client.get(form4Url(config.SEC_ARCHIVES_URL, issuerCik, acc, entry.doc)) : null;
};

try {
  const report = await backfillTable2Purchases(db, fetchXml, { dryRun, limit, accession });
  for (const i of report.inserted) console.log(`${dryRun ? "would insert" : "inserted"}: ${i.accession} ${i.owner} ${i.shares} sh $${i.value}${i.securityClass ? ` (${i.securityClass})` : ""}, filed ${i.filedAt}`);
  for (const s of report.skipped) console.log(`skipped: ${s.accession} ${s.owner} ${s.reason}`);
  console.log(`${report.inserted.length} ${dryRun ? "to insert" : "inserted"}, ${report.skipped.length} skipped, no push`);
} catch (e) {
  console.error(e instanceof Error ? e.message : "failed");
  process.exit(1);
}
