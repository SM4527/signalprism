import type Database from "better-sqlite3";
import { SecPaused, type SecClient } from "../sec/client.ts";
import { F13_MIN_PERIOD, isHolding, parseF13InfoTable, type F13Row } from "../sec/f13-parser.ts";
import { filerEntries, submissionsUrl } from "../sec/submissions.ts";
import type { SecUrls } from "../poll/poll-company.ts";
import { followedFilers } from "../poll/poll-filer.ts";
import { fetchF13Docs } from "./f13-fetch.ts";
import { applyNewHoldings, ingestF13Filing } from "./f13-ingest.ts";
import { refreshF13 } from "./f13-changes.ts";
import { holdingRows } from "./f13-holdings.ts";

/**
 * `npm run backfill:13f -- --period <YYYY-MM-DD> [--investor <slug>] [--refetch] [--dry-run]` (plan 4.1).
 *
 * For each followed filer (enabled investors): read the filer's submissions list, take its 13F-HR, 13F-HR/A, 13F-NT and
 * 13F-NT/A of that period, oldest first, and store what is not stored yet through `ingestF13Filing`, so the filing is read
 * exactly as the poll reads it (`fetchF13Docs`). Idempotent by accession. A NEW HOLDINGS amendment is applied (its rows join the
 * filer's report); periods that become complete are recorded as `completed_via = 'backfill'`.
 *
 * What it never does: send or queue anything (no `notification_log`), touch `filer_cursor`, `filer_filing_deferred` or `fetch_failure`,
 * so live polling is unaffected. Ingesting an older period leaves the current period, `is_latest`, the badge and every
 * reader output as they were; only `f13_filing`, `f13_holding`, `f13_position` and `f13_period` change.
 *
 * `--refetch`: for filings of that period that are already stored, read the information table again and compare the holdings
 * (SH, no put/call, per CUSIP: shares and value). Any difference is reported and the filing is left untouched. When the holdings are
 * identical, the put/call and PRN rows that 0.6.x skipped are added. A stored NEW HOLDINGS that was never applied (`applied = 0`) gets
 * its rows now. `--dry-run`: the GETs happen, nothing is written.
 */

export interface BackfillOptions {
  period: string;
  investorSlug?: string;
  refetch: boolean;
  dryRun: boolean;
}

export interface BackfillCounts {
  filers: number;
  stored: number;
  alreadyStored: number;
  notOnList: number;
  rowsAdded: number;
  /** NEW HOLDINGS amendments applied (or that would be). */
  newHoldingsApplied: number;
  differences: number;
  errors: number;
}

export class BackfillUsageError extends Error {}

const QUARTER_END = /^\d{4}-(03-31|06-30|09-30|12-31)$/;

/** The investors' filers to read: enabled investors (optionally one slug). Throws BackfillUsageError for an unknown or disabled slug. */
function filersFor(db: Database.Database, slug?: string): { filerCik: string; investorId: number; slug: string }[] {
  if (slug !== undefined) {
    const inv = db.prepare("SELECT enabled FROM investor WHERE slug = ?").get(slug) as { enabled: number } | undefined;
    if (!inv) throw new BackfillUsageError(`unknown investor "${slug}"`);
    if (!inv.enabled) throw new BackfillUsageError(`investor "${slug}" is disabled`);
  }
  const slugOf = db.prepare("SELECT slug FROM investor WHERE id = ?").pluck();
  return followedFilers(db)
    .map((f) => ({ ...f, slug: slugOf.get(f.investorId) as string }))
    .filter((f) => slug === undefined || f.slug === slug);
}

const errClass = (e: unknown) => (e instanceof Error ? e.name : "error");

interface StoredHolding { cusip: string; shares: string; value_usd: string }

/** Compare freshly parsed holdings with the stored ones: a list of differences, empty when identical. */
function holdingDifferences(stored: StoredHolding[], rows: F13Row[]): string[] {
  const now = new Map(rows.filter(isHolding).map((r) => [r.cusip, r]));
  const old = new Map(stored.map((h) => [h.cusip, h]));
  const out: string[] = [];
  for (const [cusip, h] of old) {
    const n = now.get(cusip);
    if (!n) out.push(`${cusip}: stored, not in the filing now`);
    else if (n.shares !== h.shares || n.valueUsd !== h.value_usd) out.push(`${cusip}: stored ${h.shares} sh / $${h.value_usd}, filing now ${n.shares} sh / $${n.valueUsd}`);
  }
  for (const cusip of now.keys()) if (!old.has(cusip)) out.push(`${cusip}: in the filing now, not stored`);
  return out;
}

/** Read the information table of one stored filing again (see the header). Returns the number of rows added (or that would be). */
function refetchOne(
  db: Database.Database,
  filing: { id: number; applied: number; report_type: string },
  accession: string,
  infoTableXml: string | null,
  dryRun: boolean,
  now: Date,
  log: (line: string) => void,
  counts: BackfillCounts,
): void {
  if (filing.report_type === "NOTICE") {
    log(`  ${accession}: a notice has no information table, nothing to re-read`);
    return;
  }
  if (!filing.applied) {
    if (infoTableXml === null) {
      log(`  ${accession}: NEW HOLDINGS not applied, and no information table was found`);
      counts.errors++;
      return;
    }
    if (dryRun) {
      log(`  ${accession}: NEW HOLDINGS would be applied`);
      counts.newHoldingsApplied++;
      return;
    }
    const r = applyNewHoldings(db, filing.id, infoTableXml, now, "backfill");
    if (r.status === "applied") {
      counts.newHoldingsApplied++;
      log(`  ${accession}: NEW HOLDINGS applied`);
    } else {
      counts.errors++;
      log(`  ${accession}: NEW HOLDINGS table did not parse${r.status === "parse_error" ? ` (${r.error})` : ""}, left unapplied`);
    }
    return;
  }
  if (infoTableXml === null) {
    log(`  ${accession}: refetch found no information table, left untouched`);
    counts.errors++;
    return;
  }
  const table = parseF13InfoTable(infoTableXml);
  if (!table.ok) {
    log(`  ${accession}: refetch parse error (${table.error}), left untouched`);
    counts.errors++;
    return;
  }
  const stored = db.prepare(`SELECT cusip, shares, value_usd FROM f13_holding h WHERE h.f13_filing_id = ? AND ${holdingRows("h")}`).all(filing.id) as StoredHolding[];
  const diffs = holdingDifferences(stored, table.table.rows);
  if (diffs.length > 0) {
    counts.differences++;
    log(`  ${accession}: HOLDINGS DIFFER from what is stored, left untouched:`);
    for (const d of diffs.slice(0, 20)) log(`    ${d}`);
    if (diffs.length > 20) log(`    ... and ${diffs.length - 20} more`);
    return;
  }
  const have = new Set(
    (db.prepare("SELECT cusip, put_call, ssh_prn_type FROM f13_holding WHERE f13_filing_id = ?").all(filing.id) as { cusip: string; put_call: string | null; ssh_prn_type: string }[]).map(
      (r) => `${r.cusip}|${r.put_call ?? ""}|${r.ssh_prn_type}`,
    ),
  );
  const missing = table.table.rows.filter((r) => !have.has(`${r.cusip}|${r.putCall ?? ""}|${r.sshPrnType}`));
  log(`  ${accession}: holdings identical (${stored.length}); ${missing.length} put/call or PRN row${missing.length === 1 ? "" : "s"} ${dryRun ? "would be " : ""}added`);
  if (missing.length === 0) return;
  counts.rowsAdded += missing.length;
  if (dryRun) return;
  const insert = db.prepare(
    "INSERT INTO f13_holding (f13_filing_id, cusip, cusip6, name_of_issuer, title_of_class, value_usd, shares, put_call, ssh_prn_type) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  );
  db.transaction(() => {
    for (const r of missing) insert.run(filing.id, r.cusip, r.cusip6, r.nameOfIssuer, r.titleOfClass, r.valueUsd, r.shares, r.putCall, r.sshPrnType);
  })();
}

/** Run the backfill. SecPaused propagates (the caller reports it); everything else is counted and logged. */
export async function backfillF13Period(
  db: Database.Database,
  client: SecClient,
  urls: SecUrls,
  opts: BackfillOptions,
  now: Date,
  log: (line: string) => void,
): Promise<BackfillCounts> {
  if (!QUARTER_END.test(opts.period)) throw new BackfillUsageError("--period must be a quarter end: YYYY-03-31, -06-30, -09-30 or -12-31");
  if (opts.period < F13_MIN_PERIOD) throw new BackfillUsageError(`--period must be ${F13_MIN_PERIOD} or later (older 13Fs report value in thousands)`);
  const counts: BackfillCounts = { filers: 0, stored: 0, alreadyStored: 0, notOnList: 0, rowsAdded: 0, newHoldingsApplied: 0, differences: 0, errors: 0 };
  const touched = new Set<number>();
  const find = db.prepare("SELECT id, applied, report_type FROM f13_filing WHERE accession_no = ?");
  const failed = db.prepare("SELECT 1 FROM filer_parse_error WHERE accession_no = ?");

  for (const f of filersFor(db, opts.investorSlug)) {
    counts.filers++;
    log(`${f.slug} / filer ${f.filerCik}`);
    let entries;
    try {
      entries = filerEntries(await client.get(submissionsUrl(urls.dataUrl, f.filerCik)), "2000-01-01").deferred
        .filter((d) => /^13F-(HR|NT)(\/A)?$/.test(d.form) && d.reportDate === opts.period)
        .sort((a, b) => a.filedAt.localeCompare(b.filedAt) || a.accession.localeCompare(b.accession));
    } catch (e) {
      if (e instanceof SecPaused) throw e;
      counts.errors++;
      log(`  submissions list failed (${errClass(e)})`);
      continue;
    }
    if (entries.length === 0) {
      counts.notOnList++;
      log(`  no 13F-HR, 13F-HR/A or 13F-NT for ${opts.period} on the filer's recent list (not filed, or older than the list reaches)`);
      continue;
    }
    for (const e of entries) {
      const stored = find.get(e.accession) as { id: number; applied: number; report_type: string } | undefined;
      if (stored && !opts.refetch) {
        counts.alreadyStored++;
        log(`  ${e.accession} (${e.form}, filed ${e.filedAt}): already stored`);
        continue;
      }
      if (!stored && failed.get(e.accession)) {
        log(`  ${e.accession} (${e.form}, filed ${e.filedAt}): a parse error is recorded for it, skipped`);
        continue;
      }
      let docs;
      try {
        docs = await fetchF13Docs(client, urls, f.filerCik, e.accession, e.doc);
      } catch (err) {
        if (err instanceof SecPaused) throw err;
        counts.errors++;
        log(`  ${e.accession} (${e.form}): fetch failed (${errClass(err)}); nothing recorded, run again`);
        continue;
      }
      if (stored) {
        log(`  ${e.accession} (${e.form}, filed ${e.filedAt}): stored, re-read`);
        refetchOne(db, stored, e.accession, docs.infoTableXml, opts.dryRun, now, log, counts);
        touched.add(f.investorId);
        continue;
      }
      if (opts.dryRun) {
        log(`  ${e.accession} (${e.form}, filed ${e.filedAt}): would store${docs.infoTableXml === null ? " (a notice, or no information table found)" : ""}`);
        counts.stored++;
        continue;
      }
      const r = ingestF13Filing(db, { accession: e.accession, filerCik: f.filerCik, investorId: f.investorId, filedAt: e.filedAt, via: "backfill", ...docs }, now);
      touched.add(f.investorId);
      if (r.status === "stored") {
        counts.stored++;
        log(`  ${e.accession} (${e.form}, filed ${e.filedAt}): stored${r.applied ? "" : " (a notice, or a NEW HOLDINGS whose table was not found: not applied)"}`);
      } else if (r.status === "parse_error") {
        counts.errors++;
        log(`  ${e.accession} (${e.form}, filed ${e.filedAt}): parse error (${r.error}), recorded`);
      } else log(`  ${e.accession}: duplicate, skipped`);
    }
  }
  if (!opts.dryRun) for (const id of touched) refreshF13(db, id, opts.period, { via: "backfill", now });
  return counts;
}
