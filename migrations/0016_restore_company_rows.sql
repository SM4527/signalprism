-- v0.3.1: restore `company` rows that retention deleted while the issuer's filings and signals stayed (the Ticker page
-- and /api/mcp/ticker then had no row to describe). Local data only: ticker and name come from ticker_map (preferring
-- the ticker the issuer's latest Form 4 was filed under), else from that filing. Inactive, no source flags, never polled.
WITH orphan AS (
  SELECT issuer_cik AS cik FROM filing
  UNION
  SELECT issuer_cik FROM signal
),
filed AS (
  SELECT f.issuer_cik AS cik, upper(replace(f.ticker, '.', '-')) AS ticker,
         row_number() OVER (PARTITION BY f.issuer_cik ORDER BY f.filed_at DESC, f.id DESC) AS rn
  FROM filing f
  WHERE f.ticker IS NOT NULL AND upper(trim(f.ticker)) NOT IN ('', 'NONE', 'N/A', 'NA')
),
pick AS (
  SELECT o.cik,
         (SELECT m.ticker FROM ticker_map m WHERE m.cik = o.cik
            ORDER BY m.ticker = coalesce((SELECT ticker FROM filed WHERE cik = o.cik AND rn = 1), '') DESC, length(m.ticker), m.ticker LIMIT 1) AS map_ticker,
         (SELECT m.name FROM ticker_map m WHERE m.cik = o.cik
            ORDER BY m.ticker = coalesce((SELECT ticker FROM filed WHERE cik = o.cik AND rn = 1), '') DESC, length(m.ticker), m.ticker LIMIT 1) AS map_name,
         (SELECT ticker FROM filed WHERE cik = o.cik AND rn = 1) AS filing_ticker
  FROM orphan o
  WHERE NOT EXISTS (SELECT 1 FROM company c WHERE c.cik = o.cik)
)
INSERT INTO company (cik, ticker, name, in_direct, in_funds, in_manual, active, added_at, inactive_since)
SELECT p.cik, coalesce(p.map_ticker, p.filing_ticker), p.map_name, 0, 0, 0, 0,
       coalesce((SELECT min(f.filed_at) FROM filing f WHERE f.issuer_cik = p.cik), strftime('%Y-%m-%d', 'now')),
       strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
FROM pick p
WHERE coalesce(p.map_ticker, p.filing_ticker) IS NOT NULL;
