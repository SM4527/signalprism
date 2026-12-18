import type Database from "better-sqlite3";
import type { Enricher, PollBudget } from "../enrich/service.ts";
import { ingestFiling } from "../ingest.ts";
import { SecPaused, type SecClient } from "../sec/client.ts";
import { form4Entries, form4Url, latestPeriodic, submissionsUrl } from "../sec/submissions.ts";
import { monthsBefore } from "../signals/dates.ts";
import { saveParseError } from "../store/filings.ts";

/** Window long enough that "first buy in 12 months" is complete for every signal in range. */
export const HISTORY_MONTHS = 13;
export const MAX_FETCH_FAILURES = 3;

export interface SecUrls {
  dataUrl: string;
  archivesUrl: string;
}

export interface PollCounts {
  filingsNew: number;
  signalsNew: number;
  errors: number;
}

export interface PollOptions {
  /** Passed to ingest: a filing older than this many days is historical (default 3). */
  maxAgeDays?: number;
  /** Price and valuation enrichment of new signals; absent when disabled. */
  enrich?: Enricher;
  /** Time left for awaiting enrichment fetches in this poll (set by `pollAll`). */
  enrichBudget?: PollBudget;
  /** 13F summaries and corrections from a live poll of a followed filer. Absent (tests, the sample) = never queued. */
  notify13f?: { mock: boolean };
}

/** A fetch that fails in a first poll stays historical when a later poll retries it. */
function recordFetchFailure(db: Database.Database, accession: string, historical: boolean, now: string): number {
  return db
    .prepare(
      `INSERT INTO fetch_failure (accession_no, failures, historical, updated_at) VALUES (?, 1, ?, ?)
       ON CONFLICT (accession_no) DO UPDATE SET failures = failures + 1, historical = max(historical, excluded.historical),
         updated_at = excluded.updated_at
       RETURNING failures`,
    )
    .pluck()
    .get(accession, +historical, now) as number;
}

const wasHistorical = (db: Database.Database, accession: string) =>
  db.prepare("SELECT historical FROM fetch_failure WHERE accession_no = ?").pluck().get(accession) === 1;

/** `firstPoll` stamps `first_polled_at`; it is only set once the submissions request has succeeded. */
function setCursor(
  db: Database.Database,
  cik: string,
  now: string,
  lastAccession: string | null,
  error: string | null,
  firstPoll = false,
) {
  db.prepare(
    `INSERT INTO company_cursor (cik, last_accession, last_polled_at, last_error, first_polled_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (cik) DO UPDATE SET last_accession = coalesce(excluded.last_accession, last_accession),
       last_polled_at = excluded.last_polled_at, last_error = excluded.last_error,
       first_polled_at = coalesce(first_polled_at, excluded.first_polled_at)`,
  ).run(cik, lastAccession, now, error, firstPoll ? now : null);
}

/**
 * Poll one company: one submissions request, then the XML of each unseen Form 4 or 4/A of the last 13 months,
 * oldest first. A first run and a later poll are the same code, except that everything ingested in a
 * company's first poll is historical (never alerted), whatever the filing date. A paused client (SecPaused) propagates.
 */
export async function pollCompany(
  db: Database.Database,
  client: SecClient,
  urls: SecUrls,
  cik: string,
  now: Date,
  options: PollOptions = {},
): Promise<PollCounts> {
  const counts: PollCounts = { filingsNew: 0, signalsNew: 0, errors: 0 };
  const stamp = now.toISOString();
  const firstPoll = !db.prepare("SELECT first_polled_at FROM company_cursor WHERE cik = ?").pluck().get(cik);
  let lastAccession: string | null = null;
  let lastError: string | null = null;

  let entries;
  try {
    const body = await client.get(submissionsUrl(urls.dataUrl, cik));
    // The same body tells the companyfacts cache whether a new 10-Q or 10-K appeared: no extra request.
    const periodic = options.enrich ? latestPeriodic(body) : null;
    if (periodic) {
      db.prepare(
        `INSERT INTO company_cursor (cik, latest_periodic_accession) VALUES (?, ?)
         ON CONFLICT (cik) DO UPDATE SET latest_periodic_accession = excluded.latest_periodic_accession`,
      ).run(cik, periodic);
    }
    const seen = db.prepare("SELECT 1 FROM filing WHERE accession_no = ?");
    entries = form4Entries(body, monthsBefore(stamp.slice(0, 10), HISTORY_MONTHS))
      .filter((e) => !seen.get(e.accession))
      .sort((a, b) => a.filedAt.localeCompare(b.filedAt) || a.accession.localeCompare(b.accession));
  } catch (e) {
    if (e instanceof SecPaused) throw e;
    setCursor(db, cik, stamp, null, `submissions: ${(e as Error).message}`);
    return { ...counts, errors: 1 };
  }

  for (const entry of entries) {
    let xml: string;
    try {
      if (!entry.doc) throw new Error("no XML document");
      xml = await client.get(form4Url(urls.archivesUrl, cik, entry.accession, entry.doc));
    } catch (e) {
      if (e instanceof SecPaused) throw e;
      counts.errors++;
      lastError = `fetch: ${(e as Error).message}`;
      if (recordFetchFailure(db, entry.accession, firstPoll, stamp) >= MAX_FETCH_FAILURES) {
        saveParseError(db, entry.accession, cik, entry.filedAt, "fetch_failed");
      }
      continue;
    }
    const historical = firstPoll || wasHistorical(db, entry.accession);
    let enrich;
    try {
      enrich = await options.enrich?.prepare({ filedAt: entry.filedAt, xml, now, budget: options.enrichBudget });
    } catch (e) {
      if (e instanceof SecPaused) throw e;
      // Enrichment is never a reason to skip a filing.
    }
    const result = ingestFiling(
      db,
      { accession: entry.accession, issuerCik: cik, filedAt: entry.filedAt, xml, historical },
      { now, maxAgeDays: options.maxAgeDays, enrich },
    );
    counts.filingsNew++;
    counts.signalsNew += result.signalIds.length;
    lastAccession = entry.accession;
  }
  setCursor(db, cik, stamp, lastAccession, lastError, firstPoll);
  return counts;
}
