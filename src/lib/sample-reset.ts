import Database from "better-sqlite3";
import { existsSync, rmSync } from "node:fs";
import { resolve, sep } from "node:path";

/** `PRAGMA application_id` written by the sample seeder ("SPSM"): marks a database the sample stack built. */
export const SAMPLE_APPLICATION_ID = 0x5350534d;

const SIDE_FILES = ["", "-wal", "-shm"];

function inDir(path: string, dir: string): boolean {
  return resolve(path).split(sep).includes(dir);
}

/** Whether `path` may be wiped: a database the sample seeder marked, one in a `sample` folder, or one with no filings. Never under `local`. */
export function isSampleDb(path: string): boolean {
  if (path === ":memory:") return false;
  if (inDir(path, "local")) return false;
  if (!existsSync(path)) return true;
  if (inDir(path, "sample")) return true;
  let db: Database.Database | undefined;
  try {
    db = new Database(path, { readonly: true, fileMustExist: true });
    if (db.pragma("application_id", { simple: true }) === SAMPLE_APPLICATION_ID) return true;
    const hasFiling = db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'filing'").get();
    return !hasFiling || db.prepare("SELECT count(*) FROM filing").pluck().get() === 0;
  } catch {
    return false;
  } finally {
    db?.close();
  }
}

/**
 * Mock mode only: delete the sample database (and its WAL files) before it is opened, so the seed always runs on an
 * empty database and reflects the current fixtures. Returns false, touching nothing, when the file is not a sample
 * database or the mode is live.
 */
export function resetSampleDb(path: string, dataMode: string): boolean {
  if (dataMode !== "mock" || !isSampleDb(path)) return false;
  for (const suffix of SIDE_FILES) rmSync(path + suffix, { force: true });
  return true;
}

/** Mark an open database as built by the sample seeder. */
export function markSampleDb(db: Database.Database): void {
  db.pragma(`application_id = ${SAMPLE_APPLICATION_ID}`);
}
