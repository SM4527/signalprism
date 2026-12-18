-- B3: the diff engine's notes ("CUSIP changed", "share count ×r (possible split; check)") and the per-filer-period
-- value-units flag. Both nullable; the after-migration step (migrations-code.ts) builds f13_change for what is stored.
ALTER TABLE f13_change ADD COLUMN note TEXT;
ALTER TABLE f13_period ADD COLUMN flags_json TEXT;
