-- 0.7.1: when a 13F filing with a recorded parse error was last read (ISO time). The live poll retries it at most once per 24 hours;
-- NULL = never retried since the error was recorded (existing rows). backfill:13f ignores it and always retries.
ALTER TABLE filer_parse_error ADD COLUMN retried_at TEXT;
