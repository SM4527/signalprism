import type Database from "better-sqlite3";

const MINUTE_MS = 60_000;

const eastern = new Intl.DateTimeFormat("en-US", {
  timeZone: "America/New_York",
  weekday: "short",
  hour: "numeric",
  minute: "numeric",
  hourCycle: "h23",
});

/** Mon-Fri 06:00-22:30 Eastern (DST follows the zone). */
export const inWindow = (at: Date): boolean => {
  const p = Object.fromEntries(eastern.formatToParts(at).map((x) => [x.type, x.value]));
  const minutes = Number(p.hour) * 60 + Number(p.minute);
  return p.weekday !== "Sat" && p.weekday !== "Sun" && minutes >= 6 * 60 && minutes <= 22 * 60 + 30;
};

/**
 * Time from a poll start to the next one: 30 minutes on weekdays 06:00-22:30 Eastern, otherwise 3 hours, shortened so
 * the next poll never lands after the next window start (04:30 ET waits 90 minutes, not 3 hours).
 */
export function nextDelayMs(from: Date): number {
  if (inWindow(from)) return 30 * MINUTE_MS;
  for (let m = 1; m < 180; m++) {
    if (inWindow(new Date(from.getTime() + m * MINUTE_MS))) return m * MINUTE_MS;
  }
  return 180 * MINUTE_MS;
}

/**
 * When the next poll is due, from the wall clock and the stored history, never from a timer:
 * the last real poll's start plus its delay, and never earlier than a stored SEC pause (`backoff_until`).
 * No history: due now. A due time in the past means "poll once now" however long the gap was.
 */
export function nextDueAt(lastStart: Date | null, now: Date, backoffUntil: Date | null = null): Date {
  const scheduled = lastStart ? new Date(lastStart.getTime() + nextDelayMs(lastStart)) : now;
  return backoffUntil && backoffUntil.getTime() > scheduled.getTime() ? backoffUntil : scheduled;
}

/** Start of the latest poll that was not interrupted (an interrupted run did no useful work, so it does not delay the next). */
export function lastPollStart(db: Database.Database): Date | null {
  const t = db.prepare("SELECT started_at FROM poll_run WHERE interrupted = 0 ORDER BY id DESC LIMIT 1").pluck().get() as string | undefined;
  return t ? new Date(t) : null;
}

/** The latest stored SEC pause end, whether or not it is already over. */
export function storedBackoff(db: Database.Database): Date | null {
  const t = db.prepare("SELECT max(backoff_until) FROM poll_run").pluck().get() as string | null;
  return t ? new Date(t) : null;
}

/** When the scheduler will poll next, from the database alone. */
export function nextPollDue(db: Database.Database, now: Date): Date {
  return nextDueAt(lastPollStart(db), now, storedBackoff(db));
}

/**
 * "Caught up after a gap of Xh": the hours between the last two polls when it was more than two intervals, else null.
 * Computed when the status page is shown; nothing is stored.
 */
export function catchUpGapHours(db: Database.Database): number | null {
  const rows = db.prepare("SELECT started_at FROM poll_run WHERE interrupted = 0 ORDER BY id DESC LIMIT 2").pluck().all() as string[];
  if (rows.length < 2) return null;
  const last = new Date(rows[0]!);
  const prev = new Date(rows[1]!);
  const gap = last.getTime() - prev.getTime();
  return gap > 2 * nextDelayMs(prev) ? Math.round(gap / 3_600_000) : null;
}
