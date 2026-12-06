import type Database from "better-sqlite3";
import { formatEt } from "../format.ts";
import { jobRanOnEtDay } from "./run-lock.ts";

/** The daily returns run starts at this Eastern time, before the poll window opens at 06:00. */
export const RETURNS_RUN_MINUTES_ET = 5 * 60 + 30;

/**
 * The daily job is due from 05:30 ET until a finished job run exists for that Eastern day. A restart after 05:30
 * still catches up; a restart after a finished run does not repeat it. Script runs, open rows and stale rows
 * do not count (see `jobRanOnEtDay`).
 */
export function returnsDue(db: Database.Database, now: Date): boolean {
  const [day, hm] = [formatEt(now.toISOString()).slice(0, 10), formatEt(now.toISOString()).slice(11, 16)];
  const minutes = Number(hm.slice(0, 2)) * 60 + Number(hm.slice(3, 5));
  return minutes >= RETURNS_RUN_MINUTES_ET && !jobRanOnEtDay(db, day);
}
