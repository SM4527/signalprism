-- Enrichment wiring (M9c).

-- Newest 10-Q, 10-K or amendment accession seen in the submissions JSON the poll already fetches:
-- a change tells the companyfacts cache it is out of date, at no extra request.
ALTER TABLE company_cursor ADD COLUMN latest_periodic_accession TEXT;

-- Provider requests per UTC hour (the hour is `YYYY-MM-DDTHH`). Status sums today's hours; a live provider's
-- hourly limit reads the current one.
CREATE TABLE price_call_hourly (
  hour_utc TEXT NOT NULL,
  provider TEXT NOT NULL,
  calls INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (hour_utc, provider)
);

-- The timeout sweep looks up rows that still wait for data.
CREATE INDEX enrichment_status ON enrichment (status);
