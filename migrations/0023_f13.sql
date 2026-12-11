-- M10 (10c): 13F-HR holdings of followed investors (latest period only), and the superinvestor badge stored on the signal.
-- Shares and values stay TEXT. A 13F that cannot be fetched or parsed goes to filer_parse_error (0021), not here.

CREATE TABLE f13_filing (
  id INTEGER PRIMARY KEY,
  accession_no TEXT NOT NULL UNIQUE,
  investor_id INTEGER NOT NULL REFERENCES investor(id),
  filer_cik TEXT NOT NULL,
  period_of_report TEXT NOT NULL,
  filed_at TEXT NOT NULL,
  -- NULL for an original 13F-HR; RESTATEMENT replaces the period's holdings; NEW HOLDINGS is stored, never merged.
  amendment_type TEXT CHECK (amendment_type IN ('RESTATEMENT', 'NEW HOLDINGS')),
  applied INTEGER NOT NULL DEFAULT 1,
  -- 1 on exactly one filing per filer: the latest-filed applied filing of the filer's newest period.
  is_latest INTEGER NOT NULL DEFAULT 0,
  total_value_usd TEXT,
  row_count INTEGER NOT NULL DEFAULT 0,
  doc_url TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE INDEX f13_filing_filer ON f13_filing (filer_cik, period_of_report);

-- SH rows without put/call, aggregated per 9-character CUSIP. Holdings of a period that is no longer the latest are deleted.
CREATE TABLE f13_holding (
  id INTEGER PRIMARY KEY,
  f13_filing_id INTEGER NOT NULL REFERENCES f13_filing(id),
  cusip TEXT NOT NULL,
  cusip6 TEXT NOT NULL,
  name_of_issuer TEXT NOT NULL,
  title_of_class TEXT,
  value_usd TEXT NOT NULL,
  shares TEXT NOT NULL
);
CREATE INDEX f13_holding_filing ON f13_holding (f13_filing_id);
CREATE INDEX f13_holding_cusip6 ON f13_holding (cusip6);

-- The period comes from the filer's submissions list, so older 13Fs are skipped without a request.
ALTER TABLE filer_filing_deferred ADD COLUMN report_date TEXT;
ALTER TABLE filer_filing_deferred ADD COLUMN processed_at TEXT;

-- The badge is decided once, when the signal is created; recompute only reads it (never rescores old signals).
ALTER TABLE signal ADD COLUMN superinvestor_json TEXT;
