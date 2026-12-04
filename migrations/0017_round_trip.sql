-- v0.3.2: a buy offset by a same-day sale in the same filing is a round trip (market-making or a hedge): shown with a
-- badge, never alerted, never in a cluster. Existing rows are filled in at startup from the stored lines
-- (src/lib/signals/round-trip-backfill.ts); no SEC fetch.
ALTER TABLE signal ADD COLUMN round_trip INTEGER NOT NULL DEFAULT 0;
ALTER TABLE signal ADD COLUMN sold_same_day_shares TEXT NOT NULL DEFAULT '0';
