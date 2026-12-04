-- Enrichment (M9): price and valuation snapshot per signal, cached price bars and trimmed company facts.
-- Decimals are TEXT. Nothing in the poll pipeline reads or writes these yet (9c).

CREATE TABLE enrichment (
  id INTEGER PRIMARY KEY,
  signal_id INTEGER NOT NULL UNIQUE REFERENCES signal(id),
  cik TEXT NOT NULL,
  ticker TEXT,
  as_of TEXT NOT NULL,
  close TEXT,
  close_date TEXT,
  dma200 TEXT,
  pct_vs_dma TEXT,
  high_52w TEXT,
  low_52w TEXT,
  pos_52w TEXT,
  eps_ttm TEXT,
  eps_basis TEXT CHECK (eps_basis IN ('diluted', 'basic')),
  eps_q4_derived INTEGER NOT NULL DEFAULT 0,
  pe_ttm TEXT,
  pe_at_insider_price TEXT,
  bvps TEXT,
  equity_tag TEXT,
  equity_includes_nci INTEGER,
  pb TEXT,
  fundamentals_period_end TEXT,
  price_source TEXT,
  status TEXT NOT NULL CHECK (status IN ('ok', 'partial', 'failed', 'timeout')),
  reasons_json TEXT NOT NULL DEFAULT '{}',
  error TEXT
);

-- Split-adjusted daily closes, about 400 calendar days per ticker (older rows are pruned).
CREATE TABLE price_bar (
  ticker TEXT NOT NULL,
  date TEXT NOT NULL,
  close_adj TEXT NOT NULL,
  source TEXT NOT NULL,
  PRIMARY KEY (ticker, date)
);

-- The day a ticker last had a successful provider fetch: at most one provider call per ticker per day.
CREATE TABLE price_fetch (
  ticker TEXT PRIMARY KEY,
  last_fetched_on TEXT NOT NULL
);

-- Companyfacts trimmed to the needed tags (never the multi-MB original).
CREATE TABLE company_facts_cache (
  cik TEXT PRIMARY KEY,
  fetched_at TEXT NOT NULL,
  last_periodic_accession TEXT,
  facts_json TEXT NOT NULL
);
