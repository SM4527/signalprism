-- v0.4.0: label-only flag. 1 when FolioPrism's exposure lookup puts a watch-list stock at or above
-- FUND_EXPOSURE_MIN_PCT of the portfolio through funds, beyond the Top 50. Read only by held_via labels
-- (src/lib/signals/held.ts, src/lib/queries/clusters.ts); never by `active`, polling or the watch list.
-- No percentages are stored.
ALTER TABLE company ADD COLUMN in_funds_exposure INTEGER NOT NULL DEFAULT 0;
