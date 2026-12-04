/**
 * The next monthly Pushover reset. The usage headers carry the reset time as of the last push; once that moment has
 * passed, the counter has reset already and the figure to show is the following month's, never a date in the past.
 * Same day and time of day (UTC), one calendar month at a time; the day is clamped for short months.
 */
export function nextMonthlyReset(resetAt: string, now: Date): string {
  const first = new Date(resetAt);
  if (Number.isNaN(first.getTime())) return resetAt;
  let d = first;
  for (let i = 1; d.getTime() <= now.getTime() && i < 600; i++) {
    const y = first.getUTCFullYear();
    const m = first.getUTCMonth() + i;
    const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
    d = new Date(Date.UTC(y, m, Math.min(first.getUTCDate(), last), first.getUTCHours(), first.getUTCMinutes(), first.getUTCSeconds()));
  }
  return d.toISOString();
}
