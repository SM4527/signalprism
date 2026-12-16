import type Database from "better-sqlite3";

export interface PollRunRow {
  startedAt: string;
  finishedAt: string | null;
  requests: number;
  filingsNew: number;
  signalsNew: number;
  errors: number;
  backoffUntil: string | null;
  interrupted: boolean;
}

export interface ParseErrorRow {
  accession: string;
  issuerCik: string;
  filedAt: string;
  error: string;
}

export function recentPollRuns(db: Database.Database, limit = 10): PollRunRow[] {
  const rows = db
    .prepare(
      `SELECT started_at, finished_at, requests, filings_new, signals_new, errors, backoff_until, interrupted
       FROM poll_run ORDER BY id DESC LIMIT ?`,
    )
    .all(limit) as Record<string, string | number | null>[];
  return rows.map((r) => ({
    startedAt: r.started_at as string,
    finishedAt: r.finished_at as string | null,
    requests: r.requests as number,
    filingsNew: r.filings_new as number,
    signalsNew: r.signals_new as number,
    errors: r.errors as number,
    backoffUntil: r.backoff_until as string | null,
    interrupted: r.interrupted === 1,
  }));
}

export interface FilerParseErrorRow {
  accession: string;
  filerCik: string;
  investor: string | null;
  filedAt: string;
  error: string;
}

/** Filings of followed investors' filers that could not be fetched or parsed (Form 4, 13D/13G, 13F); never retried. */
export function filerParseErrors(db: Database.Database, limit = 50): FilerParseErrorRow[] {
  return (
    db
      .prepare(
        `SELECT e.accession_no, e.filer_cik, i.display_name, e.filed_at, e.error
         FROM filer_parse_error e LEFT JOIN investor i ON i.id = e.investor_id ORDER BY e.filed_at DESC, e.accession_no DESC LIMIT ?`,
      )
      .all(limit) as { accession_no: string; filer_cik: string; display_name: string | null; filed_at: string; error: string }[]
  ).map((r) => ({ accession: r.accession_no, filerCik: r.filer_cik, investor: r.display_name, filedAt: r.filed_at, error: r.error }));
}

export function parseErrors(db: Database.Database, limit = 50, includeFiler = true): ParseErrorRow[] {
  // Filer-path failures have no issuer yet: their filer CIK is shown in the same column.
  const rows = db
    .prepare(
      `SELECT accession_no, issuer_cik, filed_at, parse_error FROM (
         SELECT accession_no, issuer_cik, filed_at, parse_error, id FROM filing WHERE parse_error IS NOT NULL
         ${includeFiler ? "UNION ALL\n         SELECT accession_no, filer_cik, filed_at, error, 0 FROM filer_parse_error" : ""}
       ) ORDER BY filed_at DESC, id DESC LIMIT ?`,
    )
    .all(limit) as { accession_no: string; issuer_cik: string; filed_at: string; parse_error: string }[];
  return rows.map((r) => ({ accession: r.accession_no, issuerCik: r.issuer_cik, filedAt: r.filed_at, error: r.parse_error }));
}

/** Filings that were stored but had something unreadable that did not matter (for example in Table II). */
export function parseWarnings(db: Database.Database, limit = 50): ParseErrorRow[] {
  const rows = db
    .prepare(
      `SELECT accession_no, issuer_cik, filed_at, parse_warning FROM filing
       WHERE parse_warning IS NOT NULL ORDER BY filed_at DESC, id DESC LIMIT ?`,
    )
    .all(limit) as { accession_no: string; issuer_cik: string; filed_at: string; parse_warning: string }[];
  return rows.map((r) => ({ accession: r.accession_no, issuerCik: r.issuer_cik, filedAt: r.filed_at, error: r.parse_warning }));
}

export interface NotificationRow {
  createdAt: string;
  kind: string;
  status: string;
  title: string;
  error: string | null;
}

/** Notification counts by status (all kinds). */
export function notificationCounts(db: Database.Database): Record<string, number> {
  const rows = db.prepare("SELECT status, count(*) AS n FROM notification_log GROUP BY status").all() as { status: string; n: number }[];
  return Object.fromEntries(rows.map((r) => [r.status, r.n]));
}

/** The newest notifications with their titles (the stored payload carries only title, body, URL and priority). */
export function recentNotifications(db: Database.Database, limit = 10): NotificationRow[] {
  const rows = db
    .prepare("SELECT created_at, kind, status, payload_json, error FROM notification_log ORDER BY id DESC LIMIT ?")
    .all(limit) as { created_at: string; kind: string; status: string; payload_json: string; error: string | null }[];
  return rows.map((r) => ({
    createdAt: r.created_at,
    kind: r.kind,
    status: r.status,
    title: (JSON.parse(r.payload_json) as { title: string }).title,
    error: r.error,
  }));
}

/** How many tickers the SEC ticker map holds and when it was last loaded (null when empty). */
export function tickerMapInfo(db: Database.Database): { count: number; loadedAt: string | null } {
  return db.prepare("SELECT count(*) AS count, max(updated_at) AS loadedAt FROM ticker_map").get() as {
    count: number;
    loadedAt: string | null;
  };
}

/** Accessions with at least one failed XML fetch that are not yet given up on. */
export const pendingFetchFailures = (db: Database.Database): number =>
  db
    .prepare(
      `SELECT count(*) FROM fetch_failure x
       WHERE NOT EXISTS (SELECT 1 FROM filing f WHERE f.accession_no = x.accession_no)`,
    )
    .pluck()
    .get() as number;

export interface EnrichmentStatusInfo {
  /** Rows by status (ok, partial, failed, timeout). */
  counts: Record<string, number>;
  /** Newest enrichment that recorded an error: short error classes only, never a message or key. */
  lastError: { at: string; ticker: string | null; error: string } | null;
}

/**
 * Stored enrichment errors from before error classes were named explicitly: a minified build left `facts:u` and
 * `price::not_found`. Shown as `facts:error` and `price:not_found`; the stored text is not changed.
 */
export function tidyErrorClasses(error: string): string {
  return error
    .split("; ")
    .map((part) => {
      const i = part.indexOf(":");
      if (i < 0) return part;
      const rest = part.slice(i + 1).replace(/^:+/, "");
      return `${part.slice(0, i)}:${/^[A-Za-z]?$/.test(rest) ? "error" : rest}`;
    })
    .join("; ");
}

export function enrichmentStatus(db: Database.Database): EnrichmentStatusInfo {
  const rows = db.prepare("SELECT status, count(*) AS n FROM enrichment GROUP BY status").all() as { status: string; n: number }[];
  const last = db
    .prepare("SELECT as_of, ticker, error FROM enrichment WHERE error IS NOT NULL ORDER BY as_of DESC, id DESC LIMIT 1")
    .get() as { as_of: string; ticker: string | null; error: string } | undefined;
  return {
    counts: Object.fromEntries(rows.map((r) => [r.status, r.n])),
    lastError: last ? { at: last.as_of, ticker: last.ticker, error: tidyErrorClasses(last.error) } : null,
  };
}

export interface ReturnsStatusInfo {
  /** Rows per horizon by status. */
  horizons: { days: number; ok: number; pending: number; unavailable: number }[];
  lastRun: { kind: string; startedAt: string; finishedAt: string | null; tickers: number; calls: number; stopped: string | null; error: string | null } | null;
  /** The benchmark's newest cached bar, or null when it has none yet. */
  benchmarkLatestBar: string | null;
}

/** The numbers `/api/mcp/status` reports: the 30 and 90 day horizons only (section 8 names them), nothing else. */
export function returnsApiStatus(db: Database.Database) {
  const n = (sql: string) => db.prepare(sql).pluck().get() as number;
  return {
    lastFinishedAt: db.prepare("SELECT max(finished_at) FROM returns_run WHERE finished_at IS NOT NULL").pluck().get() as string | null,
    ok30: n("SELECT count(*) FROM signal_return WHERE status = 'ok' AND horizon_days = 30"),
    ok90: n("SELECT count(*) FROM signal_return WHERE status = 'ok' AND horizon_days = 90"),
    pending: n("SELECT count(*) FROM signal_return WHERE status = 'pending' AND horizon_days IN (30, 90)"),
    unavailable: n("SELECT count(*) FROM signal_return WHERE status = 'unavailable' AND horizon_days IN (30, 90)"),
  };
}

/** Counts, the last fill run and the benchmark's latest bar: short classes and numbers only. */
export function returnsStatus(db: Database.Database, benchmark: string): ReturnsStatusInfo {
  const rows = db.prepare("SELECT horizon_days, status, count(*) AS n FROM signal_return GROUP BY horizon_days, status ORDER BY horizon_days").all() as { horizon_days: number; status: string; n: number }[];
  const byDays = new Map<number, { days: number; ok: number; pending: number; unavailable: number }>();
  for (const r of rows) {
    const h = byDays.get(r.horizon_days) ?? { days: r.horizon_days, ok: 0, pending: 0, unavailable: 0 };
    if (r.status === "ok" || r.status === "pending" || r.status === "unavailable") h[r.status] = r.n;
    byDays.set(r.horizon_days, h);
  }
  const run = db
    .prepare("SELECT kind, started_at, finished_at, tickers, calls, stopped, error FROM returns_run ORDER BY id DESC LIMIT 1")
    .get() as { kind: string; started_at: string; finished_at: string | null; tickers: number; calls: number; stopped: string | null; error: string | null } | undefined;
  const bar = db.prepare("SELECT max(date) FROM price_bar WHERE ticker = ?").pluck().get(benchmark) as string | null;
  return {
    horizons: [...byDays.values()],
    lastRun: run ? { kind: run.kind, startedAt: run.started_at, finishedAt: run.finished_at, tickers: run.tickers, calls: run.calls, stopped: run.stopped, error: run.error } : null,
    benchmarkLatestBar: bar,
  };
}
