-- v0.5.0 (4b): one row per returns fill run, both the run log and the run lock shared by the scheduler job and
-- scripts/fill-returns.ts. An open row (finished_at IS NULL) with a heartbeat newer than 15 minutes blocks other runs.
-- "Today's job ran" counts only finished 'job' rows. Counts and short classes only, never messages.

CREATE TABLE returns_run (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('job', 'script')),
  started_at TEXT NOT NULL,
  heartbeat_at TEXT NOT NULL,
  finished_at TEXT,
  tickers INTEGER NOT NULL DEFAULT 0,
  calls INTEGER NOT NULL DEFAULT 0,
  ok INTEGER NOT NULL DEFAULT 0,
  pending INTEGER NOT NULL DEFAULT 0,
  unavailable INTEGER NOT NULL DEFAULT 0,
  stopped TEXT CHECK (stopped IN ('done', 'budget', 'guard', 'reserve', 'spy')),
  error TEXT
);

CREATE INDEX returns_run_open ON returns_run (finished_at, heartbeat_at);
