-- B4 (13F quarter-over-quarter changes): period statuses, expected filers, 13F-NT, merged NEW HOLDINGS. Nothing here sends or
-- queues a notification. The code step (migrations-code.ts) applies stored NEW HOLDINGS that already have rows and rebuilds
-- positions, statuses and changes for every investor.

-- The filer's own 13F file number (cover page), to match a notice's named manager when it gives no CIK.
ALTER TABLE f13_filing ADD COLUMN form13f_file_number TEXT;

-- How and when a period first became complete (poll | backfill | migration | resolution); set once, never overwritten.
ALTER TABLE f13_period ADD COLUMN completed_via TEXT;
-- The Eastern day the statuses of this row were last evaluated (the daily tick runs when it is not today).
ALTER TABLE f13_period ADD COLUMN evaluated_on TEXT;
-- 1 when this period's changes are final: the period is complete AND the previous one is complete (B5's summary gate).
ALTER TABLE f13_period ADD COLUMN diff_final INTEGER NOT NULL DEFAULT 0;

-- One open flag per investor, period, filer and kind.
CREATE UNIQUE INDEX f13_filer_issue_open ON f13_filer_issue (investor_id, period, filer_cik, kind) WHERE resolved_at IS NULL;
