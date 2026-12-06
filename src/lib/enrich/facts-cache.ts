import type Database from "better-sqlite3";
import { SecHttpError, SecPaused } from "../sec/client.ts";
import { TRIM_VERSION, type TrimmedFacts } from "../sec/companyfacts-schema.ts";
import type { FactsSource } from "./facts-source.ts";
import { parseTrimmedFacts } from "./fundamentals.ts";

/** A cache older than this is refreshed even without a new periodic filing. */
export const FACTS_MAX_AGE_MS = 30 * 86_400_000;

/** A CIK SEC has no companyfacts for (HTTP 404) is not asked again for this long. */
export const FACTS_ABSENT_MAX_AGE_MS = 30 * 86_400_000;

export interface FactsEnsure {
  refreshed: boolean;
  /** SEC has no companyfacts for this CIK (a terminal answer, cached for 30 days), so there is nothing to compute from. */
  absent?: boolean;
  /** Set when a refresh failed but an older cache is still being used. */
  error: string | null;
}

/** Short, secret-free name of an error, for `enrichment.error` and logs: never the message. */
export function errorClass(e: unknown): string {
  const kind = (e as { kind?: unknown }).kind;
  const status = (e as { status?: unknown }).status;
  // `name`, never `constructor.name`: a production build renames classes ("u", or nothing), which stored "facts:u" and "price::not_found".
  const name = e instanceof Error && e.name ? e.name : "Error";
  return typeof kind === "string" ? `${name}:${kind}` : typeof status === "number" ? `${name}:${status}` : name;
}

export function loadFacts(db: Database.Database, cik: string): TrimmedFacts | null {
  const json = db.prepare("SELECT facts_json FROM company_facts_cache WHERE cik = ?").pluck().get(cik) as string | undefined;
  return json ? parseTrimmedFacts(JSON.parse(json)) : null;
}

/** When SEC last answered 404 for this CIK, or null. Kept past 30 days: that only means one more request is allowed. */
export function factsAbsentAt(db: Database.Database, cik: string): string | null {
  return (db.prepare("SELECT checked_at FROM company_facts_absent WHERE cik = ?").pluck().get(cik) as string | undefined) ?? null;
}

const absentFresh = (db: Database.Database, cik: string, now: Date): boolean => {
  const at = factsAbsentAt(db, cik);
  return at !== null && now.getTime() - Date.parse(at) <= FACTS_ABSENT_MAX_AGE_MS;
};

interface CacheRow {
  fetched_at: string;
  acc: string | null;
  /** Cached before the trim could recognise foreign filers, and holding no tags: worth one more fetch. */
  legacyEmpty: boolean;
}

function cacheRow(db: Database.Database, cik: string): CacheRow | undefined {
  const r = db.prepare("SELECT fetched_at, last_periodic_accession AS acc, trim_version AS v, facts_json AS json FROM company_facts_cache WHERE cik = ?").get(cik) as
    | { fetched_at: string; acc: string | null; v: number | null; json: string }
    | undefined;
  if (!r) return undefined;
  return { fetched_at: r.fetched_at, acc: r.acc, legacyEmpty: (r.v ?? 0) < TRIM_VERSION && Object.keys(parseTrimmedFacts(JSON.parse(r.json)).tags).length === 0 };
}

function factsDue(row: CacheRow | undefined, now: Date, latestPeriodic: string | null): boolean {
  return !row || row.legacyEmpty || now.getTime() - Date.parse(row.fetched_at) > FACTS_MAX_AGE_MS || (latestPeriodic !== null && latestPeriodic !== row.acc);
}

/** Whether `ensureFacts` would send a request now (no cache, an older-than-30-days cache, or a newer periodic filing seen). */
export function factsRequestNeeded(db: Database.Database, cik: string, now: Date): boolean {
  const latest = db.prepare("SELECT latest_periodic_accession FROM company_cursor WHERE cik = ?").pluck().get(cik) as string | null | undefined;
  return !absentFresh(db, cik, now) && factsDue(cacheRow(db, cik), now, latest ?? null);
}

/**
 * Keep `company_facts_cache` current with at most one request: only when there is no cache row, the submissions
 * poll saw a different newest 10-Q/10-K/amendment than the cached one (`latestPeriodic`), or the cache is more than
 * 30 days old. A failed refresh keeps the old cache (and reports the error); with no cache it throws. SecPaused always
 * propagates.
 */
export async function ensureFacts(
  db: Database.Database,
  source: FactsSource,
  cik: string,
  now: Date,
  latestPeriodic: string | null,
): Promise<FactsEnsure> {
  if (absentFresh(db, cik, now)) return { refreshed: false, absent: true, error: null };
  const row = cacheRow(db, cik);
  if (!factsDue(row, now, latestPeriodic)) return { refreshed: false, error: null };
  try {
    const facts = await source.get(cik);
    db.prepare(
      `INSERT INTO company_facts_cache (cik, fetched_at, last_periodic_accession, facts_json, trim_version) VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (cik) DO UPDATE SET fetched_at = excluded.fetched_at,
         last_periodic_accession = excluded.last_periodic_accession, facts_json = excluded.facts_json,
         trim_version = excluded.trim_version`,
    ).run(cik, now.toISOString(), latestPeriodic ?? row?.acc ?? null, JSON.stringify(facts), TRIM_VERSION);
    db.prepare("DELETE FROM company_facts_absent WHERE cik = ?").run(cik);
    return { refreshed: true, error: null };
  } catch (e) {
    // 404 is SEC's final answer for an issuer with no XBRL facts (closed-end funds): remember it, do not retry for 30 days.
    if (e instanceof SecHttpError && e.status === 404 && !row) {
      db.prepare(
        "INSERT INTO company_facts_absent (cik, checked_at) VALUES (?, ?) ON CONFLICT (cik) DO UPDATE SET checked_at = excluded.checked_at",
      ).run(cik, now.toISOString());
      return { refreshed: false, absent: true, error: null };
    }
    if (e instanceof SecPaused || !row) throw e;
    return { refreshed: false, error: errorClass(e) };
  }
}
