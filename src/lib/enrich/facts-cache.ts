import type Database from "better-sqlite3";
import { SecPaused } from "../sec/client.ts";
import type { TrimmedFacts } from "../sec/companyfacts-schema.ts";
import type { FactsSource } from "./facts-source.ts";
import { parseTrimmedFacts } from "./fundamentals.ts";

/** A cache older than this is refreshed even without a new periodic filing. */
export const FACTS_MAX_AGE_MS = 30 * 86_400_000;

export interface FactsEnsure {
  refreshed: boolean;
  /** Set when a refresh failed but an older cache is still being used. */
  error: string | null;
}

/** Short, secret-free name of an error, for `enrichment.error` and logs: never the message. */
export function errorClass(e: unknown): string {
  const kind = (e as { kind?: unknown }).kind;
  const status = (e as { status?: unknown }).status;
  const name = e instanceof Error ? e.constructor.name : "Error";
  return typeof kind === "string" ? `${name}:${kind}` : typeof status === "number" ? `${name}:${status}` : name;
}

export function loadFacts(db: Database.Database, cik: string): TrimmedFacts | null {
  const json = db.prepare("SELECT facts_json FROM company_facts_cache WHERE cik = ?").pluck().get(cik) as string | undefined;
  return json ? parseTrimmedFacts(JSON.parse(json)) : null;
}

function cacheRow(db: Database.Database, cik: string): { fetched_at: string; acc: string | null } | undefined {
  return db.prepare("SELECT fetched_at, last_periodic_accession AS acc FROM company_facts_cache WHERE cik = ?").get(cik) as
    | { fetched_at: string; acc: string | null }
    | undefined;
}

function factsDue(row: { fetched_at: string; acc: string | null } | undefined, now: Date, latestPeriodic: string | null): boolean {
  return !row || now.getTime() - Date.parse(row.fetched_at) > FACTS_MAX_AGE_MS || (latestPeriodic !== null && latestPeriodic !== row.acc);
}

/** Whether `ensureFacts` would send a request now (no cache, an older-than-30-days cache, or a newer periodic filing seen). */
export function factsRequestNeeded(db: Database.Database, cik: string, now: Date): boolean {
  const latest = db.prepare("SELECT latest_periodic_accession FROM company_cursor WHERE cik = ?").pluck().get(cik) as string | null | undefined;
  return factsDue(cacheRow(db, cik), now, latest ?? null);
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
  const row = cacheRow(db, cik);
  if (!factsDue(row, now, latestPeriodic)) return { refreshed: false, error: null };
  try {
    const facts = await source.get(cik);
    db.prepare(
      `INSERT INTO company_facts_cache (cik, fetched_at, last_periodic_accession, facts_json) VALUES (?, ?, ?, ?)
       ON CONFLICT (cik) DO UPDATE SET fetched_at = excluded.fetched_at,
         last_periodic_accession = excluded.last_periodic_accession, facts_json = excluded.facts_json`,
    ).run(cik, now.toISOString(), latestPeriodic ?? row?.acc ?? null, JSON.stringify(facts));
    return { refreshed: true, error: null };
  } catch (e) {
    if (e instanceof SecPaused || !row) throw e;
    return { refreshed: false, error: errorClass(e) };
  }
}
