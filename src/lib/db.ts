import Database from "better-sqlite3";
import { mkdirSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { AFTER_MIGRATION } from "./migrations-code.ts";

const MIGRATIONS_DIR = join(process.cwd(), "migrations");

/** Apply numbered `.sql` files that have not run yet, each in a transaction. */
export function migrate(db: Database.Database): void {
  db.exec(
    "CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY, applied_at TEXT NOT NULL)",
  );
  const done = new Set(
    db.prepare("SELECT name FROM schema_migrations").pluck().all() as string[],
  );
  const files = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith(".sql")).sort();
  const pending = files.filter((f) => !done.has(f));
  if (pending.length === 0) return;
  // The pragma is a no-op inside a transaction, so foreign keys are off around the whole run (table rebuilds copy rows
  // while references are briefly dangling) and restored after; each file still runs in its own transaction.
  const fkWas = db.pragma("foreign_keys", { simple: true }) as number;
  db.pragma("foreign_keys = OFF");
  try {
    for (const file of pending) {
      const sql = readFileSync(join(MIGRATIONS_DIR, file), "utf8");
      db.transaction(() => {
        db.exec(sql);
        AFTER_MIGRATION[file]?.(db);
        // A rebuild must not leave a dangling reference in the tables it touched.
        for (const table of CHECKED_AFTER[file] ?? []) {
          if ((db.pragma(`foreign_key_check(${table})`) as unknown[]).length > 0) throw new Error(`${file}: foreign key violation in ${table}`);
        }
        db.prepare("INSERT INTO schema_migrations VALUES (?, ?)").run(file, new Date().toISOString());
      })();
    }
  } finally {
    db.pragma(`foreign_keys = ${fkWas ? "ON" : "OFF"}`);
  }
}

/** Tables whose foreign keys are verified right after a migration that rebuilds them. */
const CHECKED_AFTER: Record<string, string[]> = { "0021_investors.sql": ["notification_log"], "0022_stakes.sql": ["notification_log"], "0033_f13_summary.sql": ["notification_log"] };

/** Latest applied migration file name, used as the schema version. */
export function schemaVersion(db: Database.Database): string {
  return db.prepare("SELECT max(name) FROM schema_migrations").pluck().get() as string;
}

const g = globalThis as { __signalprismDb?: Database.Database };

/** Process-wide database, opened once (shared by instrumentation and route handlers). */
export function getDb(path: string): Database.Database {
  return (g.__signalprismDb ??= openDb(path));
}

/** Open the database, set WAL and busy timeout, and run migrations. */
export function openDb(path: string): Database.Database {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  db.pragma("journal_mode = WAL");
  db.pragma("busy_timeout = 5000");
  db.pragma("foreign_keys = ON");
  migrate(db);
  return db;
}
