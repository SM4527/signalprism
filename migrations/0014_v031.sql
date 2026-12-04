-- v0.3.1: terminal companyfacts 404s, exchange per ticker, plan buys without enrichment.

-- A CIK that SEC has no companyfacts for (HTTP 404: closed-end funds and the like). Not a failure: remembered for
-- 30 days so nothing retries it in between.
CREATE TABLE company_facts_absent (
  cik TEXT PRIMARY KEY,
  checked_at TEXT NOT NULL
);

-- Rows that failed on such a 404 under 0.3.0: remember the CIK, then drop the row so `enrich:missing` re-enriches
-- the signal (the 404 is cached, so no SEC request is spent).
INSERT INTO company_facts_absent (cik, checked_at)
  SELECT cik, max(as_of) FROM enrichment WHERE error LIKE '%facts:SecHttpError:404%' GROUP BY cik
  ON CONFLICT (cik) DO NOTHING;
DELETE FROM enrichment WHERE error LIKE '%facts:SecHttpError:404%';

-- Plan buys (10b5-1, ESPP, DRIP, 401(k)) are not enriched any more.
DELETE FROM enrichment WHERE signal_id IN (SELECT id FROM signal WHERE plan_kind IS NOT NULL);

-- Version of the trim that produced a cached companyfacts row. NULL = before 0.3.1, which could not tell a foreign
-- (IFRS, non-USD) filer from an empty one; such a row with no tags is fetched once more.
ALTER TABLE company_facts_cache ADD COLUMN trim_version INTEGER;

-- Exchange per ticker from company_tickers_exchange.json. A ticker without a row is not listed in that file (or the
-- file was not loaded yet).
CREATE TABLE ticker_exchange (
  ticker TEXT PRIMARY KEY,
  exchange TEXT NOT NULL
);
-- Mark the map stale so the next start loads the exchange file too.
UPDATE ticker_map SET updated_at = '1970-01-01T00:00:00.000Z';
