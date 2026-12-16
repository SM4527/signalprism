-- A poll killed by a restart is marked interrupted instead of staying open forever (0.6.2).
ALTER TABLE poll_run ADD COLUMN interrupted INTEGER NOT NULL DEFAULT 0;
-- Runs already left open by an earlier restart are closed the same way (finished_at = started_at: they ended at an unknown time).
UPDATE poll_run SET interrupted = 1, finished_at = started_at WHERE finished_at IS NULL;
