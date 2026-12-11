-- M10 (10b): Schedule 13D/13G stakes of followed investors, the CUSIP map (source '13dg'), and the stake alert plumbing.
-- Shares and percentages stay TEXT. A filing that cannot be fetched or parsed goes to filer_parse_error (0021), not here.

CREATE TABLE stake_filing (
  id INTEGER PRIMARY KEY,
  accession_no TEXT NOT NULL UNIQUE,
  form_type TEXT NOT NULL,
  investor_id INTEGER NOT NULL REFERENCES investor(id),
  filer_cik TEXT NOT NULL,
  -- NULL for a legacy SC 13D/13G: the index is not fetched, so the subject company is unknown.
  issuer_cik TEXT,
  issuer_name TEXT,
  cusip TEXT,
  class_title TEXT,
  event_date TEXT,
  filed_at TEXT NOT NULL,
  amendment_no TEXT,
  is_legacy INTEGER NOT NULL DEFAULT 0,
  -- Highest percent of class among the investor's reporting persons, as a percentage string; NULL when legacy.
  stake_pct TEXT,
  -- stake_pct of the previous structured filing of the same investor and issuer; NULL when there is none or it was legacy.
  prev_stake_pct TEXT,
  item4_excerpt TEXT,
  doc_url TEXT NOT NULL,
  -- 1 when ingested during a backfill or filed more than 7 days before it was processed: never alerted.
  historical INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL
);
CREATE INDEX stake_filing_pair ON stake_filing (investor_id, issuer_cik, filed_at);

CREATE TABLE stake_person (
  id INTEGER PRIMARY KEY,
  stake_filing_id INTEGER NOT NULL REFERENCES stake_filing(id),
  person_cik TEXT,
  name TEXT NOT NULL,
  aggregate_shares TEXT,
  pct_of_class TEXT,
  sole_vote TEXT,
  shared_vote TEXT,
  sole_disp TEXT,
  shared_disp TEXT
);
CREATE INDEX stake_person_filing ON stake_person (stake_filing_id);

CREATE TABLE cusip_map (
  cusip6 TEXT PRIMARY KEY,
  issuer_cik TEXT NOT NULL,
  ticker TEXT,
  source TEXT NOT NULL CHECK (source IN ('13dg', 'manual', 'name')),
  confirmed INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL
);

-- Global settings, stored like investor_f4_min_value. No per-investor settings.
ALTER TABLE notification_config ADD COLUMN investor_13g_mode TEXT NOT NULL DEFAULT 'digest' CHECK (investor_13g_mode IN ('off', 'digest', 'push'));
ALTER TABLE notification_config ADD COLUMN investor_13da_min_pp TEXT NOT NULL DEFAULT '1.0';

-- notification_log.kind gains 'stake' and the table gains stake_filing_id. A CHECK cannot be altered, so the table is
-- rebuilt as 0021 did: same columns, the UNIQUE dedup_key and both indexes, rows copied in id order.
CREATE TABLE notification_log_new (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('signal', 'cluster', 'digest', 'test', 'investor', 'stake')),
  rule_id INTEGER REFERENCES alert_rule(id),
  signal_id INTEGER REFERENCES signal(id),
  cluster_id INTEGER,
  stake_filing_id INTEGER REFERENCES stake_filing(id),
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
