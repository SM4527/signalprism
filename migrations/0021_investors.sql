-- M10 (10a): followed investors. Their Form 4 trades as 10% owners flow through the existing signal path.
-- 13D/13G/13F accessions seen on a filer's list are only recorded here (filer_filing_deferred) until 10b/10c.
-- Shares, prices, values and percentages stay TEXT. Nothing here holds a token, key or the user's holdings.

CREATE TABLE investor (
  id INTEGER PRIMARY KEY,
  slug TEXT NOT NULL UNIQUE,
  display_name TEXT NOT NULL,
  style TEXT,
  enabled INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL
);

CREATE TABLE investor_filer (
  investor_id INTEGER NOT NULL REFERENCES investor(id),
  filer_cik TEXT NOT NULL UNIQUE,
  label TEXT
);

-- Excluded issuers are stored and shown, but never trigger Form 4 alerts and never give the badge.
CREATE TABLE investor_excluded_issuer (
  investor_id INTEGER NOT NULL REFERENCES investor(id),
  issuer_cik TEXT NOT NULL,
  added_by TEXT NOT NULL CHECK (added_by IN ('ticker', 'cusip', 'manual')),
  source_value TEXT,
  note TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (investor_id, issuer_cik)
);

-- An exclusion that did not resolve to an issuer CIK: shown, never silently dropped, retried after a ticker-map refresh.
CREATE TABLE investor_exclusion_unresolved (
  investor_id INTEGER NOT NULL REFERENCES investor(id),
  source_value TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (investor_id, source_value)
);

CREATE TABLE filer_cursor (
  filer_cik TEXT PRIMARY KEY,
  last_accession TEXT,
  last_polled_at TEXT,
  last_error TEXT,
  backfill_done INTEGER NOT NULL DEFAULT 0
);

-- 13D/13G/13F accessions seen on a filer's list and left for 10b/10c to pick up.
CREATE TABLE filer_filing_deferred (
  accession_no TEXT PRIMARY KEY,
  filer_cik TEXT NOT NULL,
  investor_id INTEGER REFERENCES investor(id),
  form_type TEXT NOT NULL,
  filed_at TEXT NOT NULL,
  first_seen_at TEXT NOT NULL
);

-- A Form 4 from a filer list that could not be fetched or parsed. `filing.issuer_cik` is NOT NULL and the issuer is
-- unknown before parsing, so it is kept here. The accession counts as seen and is never retried.
CREATE TABLE filer_parse_error (
  accession_no TEXT PRIMARY KEY,
  filer_cik TEXT NOT NULL,
  investor_id INTEGER REFERENCES investor(id),
  filed_at TEXT NOT NULL,
  error TEXT NOT NULL
);

ALTER TABLE company ADD COLUMN in_followed INTEGER NOT NULL DEFAULT 0;
ALTER TABLE signal ADD COLUMN investor_id INTEGER REFERENCES investor(id);
ALTER TABLE signal ADD COLUMN source TEXT NOT NULL DEFAULT 'watchlist' CHECK (source IN ('watchlist', 'investor'));
CREATE INDEX signal_investor ON signal (investor_id);

ALTER TABLE notification_config ADD COLUMN investor_f4_min_value TEXT NOT NULL DEFAULT '1000000';

-- notification_log.kind gains 'investor'. A CHECK cannot be altered, so the table is rebuilt as 0009 did:
-- same columns, the UNIQUE dedup_key and both indexes, rows copied in id order. Nothing references this table.
CREATE TABLE notification_log_new (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('signal', 'cluster', 'digest', 'test', 'investor')),
  rule_id INTEGER REFERENCES alert_rule(id),
  signal_id INTEGER REFERENCES signal(id),
  cluster_id INTEGER,
  issuer_cik TEXT,
  insiders_json TEXT,
  dedup_key TEXT NOT NULL UNIQUE,
  status TEXT NOT NULL CHECK (status IN ('held', 'sending', 'sent', 'logged', 'failed')),
  priority INTEGER NOT NULL DEFAULT 0 CHECK (priority IN (0, 1)),
  digest INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0,
  digested_in INTEGER,
  payload_json TEXT NOT NULL,
  created_at TEXT NOT NULL,
  sent_at TEXT,
  error TEXT
);
INSERT INTO notification_log_new
  (id, kind, rule_id, signal_id, cluster_id, issuer_cik, insiders_json, dedup_key, status, priority, digest, attempts,
   digested_in, payload_json, created_at, sent_at, error)
  SELECT id, kind, rule_id, signal_id, cluster_id, issuer_cik, insiders_json, dedup_key, status, priority, digest, attempts,
   digested_in, payload_json, created_at, sent_at, error FROM notification_log ORDER BY id;
DROP TABLE notification_log;
ALTER TABLE notification_log_new RENAME TO notification_log;
CREATE INDEX notification_log_status ON notification_log (status, created_at);
CREATE INDEX notification_log_cluster ON notification_log (issuer_cik, kind, created_at);
