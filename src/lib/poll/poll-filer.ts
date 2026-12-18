import type Database from "better-sqlite3";
import { ingestFiling } from "../ingest.ts";
import { fetchF13Docs } from "../investors/f13-fetch.ts";
import { ingestF13Filing } from "../investors/f13-ingest.ts";
import { ingestStakeFiling } from "../investors/stake-ingest.ts";
import { parseForm4 } from "../sec/form4-parser.ts";
import { SecPaused, type SecClient } from "../sec/client.ts";
import { filerEntries, form4Url, submissionsUrl } from "../sec/submissions.ts";
import { F13_MIN_PERIOD } from "../sec/f13-parser.ts";
import { previousQuarterEnd } from "../investors/f13-deadline.ts";
import { isLegacyStakeForm, isStakeForm } from "../sec/sched13-parser.ts";
import { addDays, monthsBefore } from "../signals/dates.ts";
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
 * 13D/13G/13F accessions are recorded in `filer_filing_deferred`; the 13D/13G ones are then fetched and stored
 * (`pollStakes`), and the 13F ones of the filer's newest period only (`pollF13s`; older periods are marked processed
 * without a request). An idle cycle is the one request. Everything ingested before `backfill_done` is historical and never pushes. SecPaused propagates.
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
  let stakes: StakeEntry[] = [];
  let f13s: StakeEntry[] = [];
  try {
    const found = filerEntries(await client.get(submissionsUrl(urls.dataUrl, filerCik)), since);
    const seenFiling = db.prepare("SELECT 1 FROM filing WHERE accession_no = ?");
    const seenError = db.prepare("SELECT 1 FROM filer_parse_error WHERE accession_no = ?");
    const record = db.prepare(
      `INSERT INTO filer_filing_deferred (accession_no, filer_cik, investor_id, form_type, filed_at, first_seen_at, report_date)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (accession_no) DO UPDATE SET report_date = coalesce(report_date, excluded.report_date)`,
    );
    db.transaction(() => {
      for (const d of found.deferred) record.run(d.accession, filerCik, investorId, d.form, d.filedAt, stamp, d.reportDate);
    })();
    stakes = found.deferred.filter((d) => isStakeForm(d.form) || isLegacyStakeForm(d.form));
    f13s = found.deferred.filter((d) => isF13Form(d.form));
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
  const stakeError = await pollStakes(db, client, urls, filerCik, investorId, stakes, backfill, now, counts);
  const f13Error = await pollF13s(db, client, urls, filerCik, investorId, f13s, now, counts, backfill ? undefined : options.notify13f);
  setFilerCursor(db, filerCik, stamp, lastAccession, lastError ?? stakeError ?? f13Error, true);
  return counts;
}

/** A 13D/13G filed more than this many days before it is processed is historical: stored, never alerted. */
export const STAKE_ALERT_MAX_AGE_DAYS = 7;

type StakeEntry = { accession: string; form: string; filedAt: string; doc: string | null; reportDate?: string | null };

/**
 * The 13D/13G filings on a filer's list that are not stored yet, oldest first (so the stake chain and `prev_stake_pct`
 * are right). A legacy `SC 13D/13G` is stored from the list alone, with no request. An XML filing is fetched; a fetch
 * that keeps failing becomes a `filer_parse_error` like a Form 4. Historical = the filer's backfill, a filing older than
 * seven days at processing, or one whose earlier fetch failed in a backfill. SecPaused propagates.
 */
async function pollStakes(
  db: Database.Database,
  client: SecClient,
  urls: SecUrls,
  filerCik: string,
  investorId: number,
  entries: StakeEntry[],
  backfill: boolean,
  now: Date,
  counts: PollCounts,
): Promise<string | null> {
  const stamp = now.toISOString();
  const cutoff = addDays(stamp.slice(0, 10), -STAKE_ALERT_MAX_AGE_DAYS);
  const stored = db.prepare("SELECT 1 FROM stake_filing WHERE accession_no = ?");
  const failed = db.prepare("SELECT 1 FROM filer_parse_error WHERE accession_no = ?");
  const todo = entries
    .filter((e) => !stored.get(e.accession) && !failed.get(e.accession))
    .sort((a, b) => a.filedAt.localeCompare(b.filedAt) || a.accession.localeCompare(b.accession));
  let lastError: string | null = null;
  for (const e of todo) {
    let xml: string | null = null;
    if (!isLegacyStakeForm(e.form)) {
      try {
        if (!e.doc) throw new Error("no XML document");
        xml = await client.get(form4Url(urls.archivesUrl, filerCik, e.accession, e.doc));
      } catch (err) {
        if (err instanceof SecPaused) throw err;
        counts.errors++;
        lastError = `fetch: ${(err as Error).name}`;
        const failures = db
          .prepare(
            `INSERT INTO fetch_failure (accession_no, failures, historical, updated_at) VALUES (?, 1, ?, ?)
             ON CONFLICT (accession_no) DO UPDATE SET failures = failures + 1, historical = max(historical, excluded.historical),
               updated_at = excluded.updated_at
             RETURNING failures`,
          )
          .pluck()
          .get(e.accession, +(backfill || e.filedAt < cutoff), stamp) as number;
        if (failures >= MAX_FETCH_FAILURES) saveFilerParseError(db, e.accession, filerCik, e.filedAt, "fetch_failed");
        continue;
      }
    }
    const historical =
      backfill || e.filedAt < cutoff || db.prepare("SELECT historical FROM fetch_failure WHERE accession_no = ?").pluck().get(e.accession) === 1;
    const result = ingestStakeFiling(db, { accession: e.accession, filerCik, investorId, formType: e.form, filedAt: e.filedAt, xml, historical }, now);
    // A parse error is recorded in `filer_parse_error` and shown on Status; like a Form 4 one it is not a poll error.
    if (result.status === "stored") counts.filingsNew++;
  }
  return lastError;
}

const RETRY_AFTER_MS = 24 * 60 * 60 * 1000;
const isF13Form = (form: string) => /^13F-(HR|NT)(\/A)?$/.test(form);
/** An amendment or a notice (not an original 13F-HR). */
const isAmendmentOrNotice = (form: string) => form !== "13F-HR";

/**
 * The 13F-HR, 13F-HR/A, 13F-NT and 13F-NT/A filings on a filer's list. The period comes from the list (`reportDate`).
 * Fetched: every filing of the filer's newest period (a filer that switches to notices counts as filed), and an amendment
 * or notice of an older period when the investor already has that period stored or it is the quarter before the newest
 * (expected filers need it). Every other filing of an older period (an original 13F-HR, which `backfill:13f` reads on
 * request), one before 2022-12-31, or one without a period is marked processed without a request. Unstored filings are fetched
 * oldest first: the primary document, and for anything but a notice the filing's `index.json` and information table. A
 * fetch that keeps failing becomes a `filer_parse_error`. A 13F filing itself never alerts; outside the filer's first poll (backfill) and mock
 * mode, one that completes a quarter queues the quarter summary (`f13-summary.ts`). SecPaused propagates.
 */
async function pollF13s(
  db: Database.Database,
  client: SecClient,
  urls: SecUrls,
  filerCik: string,
  investorId: number,
  entries: StakeEntry[],
  now: Date,
  counts: PollCounts,
  notify?: { mock: boolean },
): Promise<string | null> {
  const stamp = now.toISOString();
  const newest = entries.reduce<string>((m, e) => (e.reportDate && e.reportDate > m ? e.reportDate : m), "");
  const processed = db.prepare("UPDATE filer_filing_deferred SET processed_at = ? WHERE accession_no = ? AND processed_at IS NULL");
  const isDone = db.prepare("SELECT processed_at IS NOT NULL FROM filer_filing_deferred WHERE accession_no = ?").pluck();
  const stored = db.prepare("SELECT 1 FROM f13_filing WHERE accession_no = ?");
  // A recorded parse error is retried by the live poll at most once per 24 hours (`retried_at`; NULL = never retried).
  const failedRow = db.prepare("SELECT retried_at FROM filer_parse_error WHERE accession_no = ?");
  const failed = { get: (a: string) => failedRow.get(a) as { retried_at: string | null } | undefined };
  const retryDue = (a: string) => {
    const f = failed.get(a);
    return !!f && (f.retried_at === null || now.getTime() - Date.parse(f.retried_at) >= RETRY_AFTER_MS);
  };
  const markRetried = db.prepare("UPDATE filer_parse_error SET retried_at = ? WHERE accession_no = ?");
  const storedPeriods = new Set(db.prepare("SELECT DISTINCT period_of_report FROM f13_filing WHERE investor_id = ?").pluck().all(investorId) as string[]);
  const beforeNewest = previousQuarterEnd(newest);
  let lastError: string | null = null;
  for (const e of [...entries].sort((a, b) => a.filedAt.localeCompare(b.filedAt) || a.accession.localeCompare(b.accession))) {
    // A filing with a recorded parse error is read again (the cause may be fixed) when its last try is 24 hours old; its error is cleared when it stores.
    const hasError = !!failed.get(e.accession);
    if (hasError && !retryDue(e.accession)) continue;
    if (isDone.get(e.accession) === 1 && !hasError) continue;
    const wanted = !!e.reportDate && (e.reportDate >= newest || (isAmendmentOrNotice(e.form) && (storedPeriods.has(e.reportDate) || e.reportDate === beforeNewest)));
    if (stored.get(e.accession) || !e.reportDate || e.reportDate < F13_MIN_PERIOD || !wanted) {
      processed.run(stamp, e.accession);
      continue;
    }
    let primaryXml: string;
    let infoTableXml: string | null = null;
    if (hasError) markRetried.run(stamp, e.accession);
    try {
      ({ primaryXml, infoTableXml } = await fetchF13Docs(client, urls, filerCik, e.accession, e.doc));
    } catch (err) {
      if (err instanceof SecPaused) throw err;
      counts.errors++;
      lastError = `fetch: ${(err as Error).name}`;
      const failures = db
        .prepare(
          `INSERT INTO fetch_failure (accession_no, failures, historical, updated_at) VALUES (?, 1, 0, ?)
           ON CONFLICT (accession_no) DO UPDATE SET failures = failures + 1, updated_at = excluded.updated_at
           RETURNING failures`,
        )
        .pluck()
        .get(e.accession, stamp) as number;
      if (failures >= MAX_FETCH_FAILURES) {
        saveFilerParseError(db, e.accession, filerCik, e.filedAt, "fetch_failed");
        processed.run(stamp, e.accession);
      }
      continue;
    }
    const result = ingestF13Filing(db, { accession: e.accession, filerCik, investorId, filedAt: e.filedAt, primaryXml, infoTableXml, notify }, now);
    if (result.status === "stored") counts.filingsNew++;
    processed.run(stamp, e.accession);
  }
  return lastError;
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
