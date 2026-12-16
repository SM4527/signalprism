/**
 * Usage: npm run rescore:remarks -- [--dry-run] [--limit N] [--accession <accession>]
 * One-off for 0.6.2: owners whose officer title is "See Remarks" were scored with the bare-flag role before 0.6.1 read
 * `<remarks>`. Re-fetches each filing through the SEC client (SEC_USER_AGENT from the environment; the filing's folder under
 * the issuer's archive path first, the issuer's submissions list only as a fallback), re-derives the role with the current
 * parser, then rescores the issuer and re-clusters. `officer_title_raw` stays as filed. No alert is evaluated, no
 * notification_log row is written, returns are untouched, and a cluster this creates or grows never pushes later.
 * Stops and reports if a score or cluster moves for any reason other than the role. Idempotent. --dry-run runs the same
 * code in a rolled-back transaction and lists every change, including other signals the issuer recompute rescored.
 * Run it inside the container like watch:add; live mode only. Never run it against a stack you have not backed up.
 */
import { loadConfig } from "../src/lib/config.ts";
import { openDb } from "../src/lib/db.ts";
import { SecClient } from "../src/lib/sec/client.ts";
import { archiveFetcher, candidates, rescoreRemarks } from "../src/lib/signals/rescore-remarks.ts";

const args = process.argv.slice(2);
const dryRun = args.includes("--dry-run");
const at = args.indexOf("--limit");
const ac = args.indexOf("--accession");
const limit = at >= 0 ? Number(args[at + 1]) : undefined;
const accession = ac >= 0 ? args[ac + 1] : undefined;
const valueIdx = new Set([at >= 0 ? at + 1 : -1, ac >= 0 ? ac + 1 : -1]);
const unknown = args.filter((a, i) => a !== "--dry-run" && a !== "--limit" && a !== "--accession" && !valueIdx.has(i));
if (unknown.length || (limit !== undefined && (!Number.isInteger(limit) || limit < 1)) || (ac >= 0 && (!accession || accession.startsWith("--")))) {
  console.error("Usage: rescore-remarks.ts [--dry-run] [--limit N] [--accession <accession>]");
  process.exit(2);
}

const config = loadConfig();
if (config.DATA_MODE !== "live") {
  console.error("DATA_MODE is not live: nothing to fetch. (The sample stack makes no SEC requests.)");
  process.exit(1);
}
const db = openDb(config.DB_PATH);
const found = candidates(db, accession);
console.log(`${found.length} filing${found.length === 1 ? "" : "s"} with a "See Remarks" owner to re-check${dryRun ? " (dry run)" : ""}`);
if (found.length === 0) process.exit(0);

const client = new SecClient({ userAgent: config.SEC_USER_AGENT! });
try {
  const r = await rescoreRemarks(db, archiveFetcher(client, { dataUrl: config.SEC_DATA_URL, archivesUrl: config.SEC_ARCHIVES_URL }), { dryRun, limit, accession });
  const verb = dryRun ? "would change" : "changed";
  for (const c of r.changed) console.log(`${verb}: ${c.ticker ?? "?"} ${c.owner} filed ${c.filedAt} (${c.accession}) ${c.oldRole} -> ${c.newRole}, score ${c.oldScore} -> ${c.newScore}, ${c.cluster}`);
  for (const a of r.alsoRescored) console.log(`also rescored: ${a.ticker ?? "?"} ${a.owner} (${a.accession}) score ${a.oldScore} -> ${a.newScore}`);
  for (const u of r.unchanged) console.log(`unchanged: ${u.accession} ${u.owner}`);
  for (const f of r.fetchFailed) console.log(`fetch_failed: ${f.accession}`);
  for (const f of r.parseError) console.log(`parse_error: ${f.accession}`);
  for (const f of r.ownerMismatch) console.log(`owner_mismatch: ${f.accession}`);
  console.log(
    `${r.changed.length} ${verb}, ${r.alsoRescored.length} also rescored, ${r.unchanged.length} unchanged, ${r.fetchFailed.length} fetch_failed, ` +
      `${r.parseError.length + r.ownerMismatch.length} parse_error/owner_mismatch, no push`,
  );
  if (r.drift) {
    console.error(`STOPPED: ${r.drift.ticker ?? "?"} ${r.drift.accession}: a recompute with no role change already moves stored values (not the role):`);
    for (const i of r.drift.items) console.error(`  ${i}`);
    process.exit(3);
  }
} catch (e) {
  console.error(e instanceof Error ? e.name : "failed");
  process.exit(1);
}
