import type Database from "better-sqlite3";
import { ingestFiling } from "../ingest.ts";
import { parseForm4 } from "../sec/form4-parser.ts";
import { SecPaused, type SecClient } from "../sec/client.ts";
import { filerEntries, form4Url, submissionsUrl } from "../sec/submissions.ts";
import { monthsBefore } from "../signals/dates.ts";
import { saveFilerParseError } from "../store/filings.ts";
import { HISTORY_MONTHS, MAX_FETCH_FAILURES, type PollCounts, type PollOptions, type SecUrls } from "./poll-company.ts";

function setFilerCursor(db: Database.Database, cik: string, now: string, lastAccession: string | null, error: string | null, backfillDone: boolean) {
  db.prepare(
    `INSERT INTO filer_cursor (filer_cik, last_accession, last_polled_at, last_error, backfill_done) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (filer_cik) DO UPDATE SET last_accession = coalesce(excluded.last_accession, last_accession),
       last_polled_at = excluded.last_polled_at, last_error = excluded.last_error,
       backfill_done = max(backfill_done, excluded.backfill_done)`,
  ).run(cik, lastAccession, now, error, +backfillDone);
}

/**
 * Poll one followed filer CIK: one submissions request, then the XML of each unseen Form 4 or 4/A in the last 13 months,
 * oldest first. Unseen = not stored as a filing, not a recorded filer parse error, not already failed for good.
 * 13D/13G/13F accessions are only recorded in `filer_filing_deferred` (10b/10c pick them up). An idle cycle is
 * the one request. Everything ingested before `backfill_done` is historical and never pushes. SecPaused propagates.
 */
export async function pollFiler(
  db: Database.Database,
  client: SecClient,
  urls: SecUrls,
  filerCik: string,
  investorId: number,
  now: Date,
  options: PollOptions = {},
): Promise<PollCounts> {
  const counts: PollCounts = { filingsNew: 0, signalsNew: 0, errors: 0 };
  const stamp = now.toISOString();
  const backfill = !db.prepare("SELECT backfill_done FROM filer_cursor WHERE filer_cik = ?").pluck().get(filerCik);
  const since = monthsBefore(stamp.slice(0, 10), HISTORY_MONTHS);
  let entries;
  try {
    const found = filerEntries(await client.get(submissionsUrl(urls.dataUrl, filerCik)), since);
    const seenFiling = db.prepare("SELECT 1 FROM filing WHERE accession_no = ?");
    const seenError = db.prepare("SELECT 1 FROM filer_parse_error WHERE accession_no = ?");
    const record = db.prepare(
      "INSERT OR IGNORE INTO filer_filing_deferred (accession_no, filer_cik, investor_id, form_type, filed_at, first_seen_at) VALUES (?, ?, ?, ?, ?, ?)",
    );
    db.transaction(() => {
      for (const d of found.deferred) record.run(d.accession, filerCik, investorId, d.form, d.filedAt, stamp);
    })();
    entries = found.form4
      .filter((e) => !seenFiling.get(e.accession) && !seenError.get(e.accession))
      .sort((a, b) => a.filedAt.localeCompare(b.filedAt) || a.accession.localeCompare(b.accession));
  } catch (e) {
    if (e instanceof SecPaused) throw e;
    // Error class only: never a message or body.
    setFilerCursor(db, filerCik, stamp, null, `submissions: ${(e as Error).name}`, false);
    return { ...counts, errors: 1 };
  }

  let lastAccession: string | null = null;
  let lastError: string | null = null;
  for (const entry of entries) {
    let xml: string;
    try {
      if (!entry.doc) throw new Error("no XML document");
      xml = await client.get(form4Url(urls.archivesUrl, filerCik, entry.accession, entry.doc));
    } catch (e) {
      if (e instanceof SecPaused) throw e;
      counts.errors++;
      lastError = `fetch: ${(e as Error).name}`;
      const failures = db
        .prepare(
          `INSERT INTO fetch_failure (accession_no, failures, historical, updated_at) VALUES (?, 1, ?, ?)
           ON CONFLICT (accession_no) DO UPDATE SET failures = failures + 1, historical = max(historical, excluded.historical),
             updated_at = excluded.updated_at
           RETURNING failures`,
        )
        .pluck()
        .get(entry.accession, +backfill, stamp) as number;
      if (failures >= MAX_FETCH_FAILURES) saveFilerParseError(db, entry.accession, filerCik, entry.filedAt, "fetch_failed");
      continue;
    }
    const historical =
      backfill || db.prepare("SELECT historical FROM fetch_failure WHERE accession_no = ?").pluck().get(entry.accession) === 1;
    // Enrich only when the filing is at a watch-list issuer (its signals are 'watchlist'); a followed-only issuer gets
    // no price or facts fetch. A filing that arrives here first is enriched like one from the issuer path.
    let enrich;
    if (options.enrich) {
      try {
        const parsed = parseForm4(xml);
        if (parsed.ok && db.prepare("SELECT active FROM company WHERE cik = ?").pluck().get(parsed.form4.issuerCik) === 1) {
          enrich = await options.enrich.prepare({ filedAt: entry.filedAt, xml, now, budget: options.enrichBudget });
        }
      } catch (e) {
        if (e instanceof SecPaused) throw e;
        // Enrichment is never a reason to skip a filing; the sweep picks it up.
      }
    }
    const result = ingestFiling(
      db,
      { accession: entry.accession, issuerCik: filerCik, filedAt: entry.filedAt, xml, historical, fromFilerCik: filerCik },
      { now, maxAgeDays: options.maxAgeDays, enrich },
    );
    counts.filingsNew++;
    counts.signalsNew += result.signalIds.length;
    lastAccession = entry.accession;
  }
  setFilerCursor(db, filerCik, stamp, lastAccession, lastError, true);
  return counts;
}

/** Every enabled investor's filer CIKs, in a stable order. */
export function followedFilers(db: Database.Database): { filerCik: string; investorId: number }[] {
  return (
    db
      .prepare(
        `SELECT f.filer_cik, f.investor_id FROM investor_filer f JOIN investor i ON i.id = f.investor_id
         WHERE i.enabled = 1 ORDER BY f.filer_cik`,
      )
      .all() as { filer_cik: string; investor_id: number }[]
  ).map((r) => ({ filerCik: r.filer_cik, investorId: r.investor_id }));
}
