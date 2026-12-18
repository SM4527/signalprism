-- B5a (13F quarter-over-quarter changes): summaries and corrections go through the existing notification machinery.
-- Nothing here queues or sends a notification; the code never inserts an 'f13' row from a migration.

-- The summary mode (off | digest | push), next to the 13G mode. Env INVESTOR_13F_SUMMARY_MODE seeds it on first start only.
ALTER TABLE notification_config ADD COLUMN investor_13f_summary_mode TEXT NOT NULL DEFAULT 'digest' CHECK (investor_13f_summary_mode IN ('off', 'digest', 'push'));

-- What the last summary or correction listed, per in_summary item (cusip, kind, shares change, shares change %, name, ticker),
-- so a later recompute is compared with what was sent, never with `version`. Set when the row is queued.
ALTER TABLE f13_period ADD COLUMN summary_items_json TEXT;

-- notification_log.kind gains 'f13'. A CHECK cannot be altered, so the table is rebuilt as 0022 did: same columns, the
-- UNIQUE dedup_key and both indexes, rows copied in id order.
CREATE TABLE notification_log_new (
  id INTEGER PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('signal', 'cluster', 'digest', 'test', 'investor', 'stake', 'f13')),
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
  error TEXT,
  f13_investor_id INTEGER REFERENCES investor(id),
  f13_period TEXT
);
INSERT INTO notification_log_new
  (id, kind, rule_id, signal_id, cluster_id, stake_filing_id, issuer_cik, insiders_json, dedup_key, status, priority, digest, attempts,
   digested_in, payload_json, created_at, sent_at, error, f13_investor_id, f13_period)
  SELECT id, kind, rule_id, signal_id, cluster_id, stake_filing_id, issuer_cik, insiders_json, dedup_key, status, priority, digest, attempts,
   digested_in, payload_json, created_at, sent_at, error, f13_investor_id, f13_period FROM notification_log ORDER BY id;
DROP TABLE notification_log;
ALTER TABLE notification_log_new RENAME TO notification_log;
CREATE INDEX notification_log_status ON notification_log (status, created_at);
CREATE INDEX notification_log_cluster ON notification_log (issuer_cik, kind, created_at);
