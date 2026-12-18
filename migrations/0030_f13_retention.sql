-- B2 (13F quarter-over-quarter changes): keep every 13F period, store every information-table row, and materialize
-- per-investor-per-period positions. Tables and columns for B3-B5 are created here and stay empty until those steps fill
-- them. Shares, values and percentages stay TEXT. Nothing here sends or queues a notification.

ALTER TABLE f13_filing ADD COLUMN amendment_no TEXT;
-- HOLDINGS (13F-HR, 13F-HR/A), NOTICE (13F-NT), COMBINATION (B4 fills the last two).
ALTER TABLE f13_filing ADD COLUMN report_type TEXT NOT NULL DEFAULT 'HOLDINGS';
ALTER TABLE f13_filing ADD COLUMN other_managers_json TEXT;
ALTER TABLE f13_filing ADD COLUMN superseded_by INTEGER REFERENCES f13_filing(id);
-- A problem that did not block the filing (such as rows skipped for an unknown putCall), for Status and the Investor page.
ALTER TABLE f13_filing ADD COLUMN parse_warning TEXT;

-- Every information-table row is stored, aggregated per (cusip, put_call, ssh_prn_type). A "holding" is an SH row
-- without put/call; existing rows are exactly that. Older periods' rows are no longer deleted.
ALTER TABLE f13_holding ADD COLUMN put_call TEXT;
ALTER TABLE f13_holding ADD COLUMN ssh_prn_type TEXT NOT NULL DEFAULT 'SH';
CREATE INDEX f13_holding_kind ON f13_holding (f13_filing_id, put_call, ssh_prn_type);

ALTER TABLE investor_filer ADD COLUMN f13_retired_from TEXT;

ALTER TABLE notification_log ADD COLUMN f13_investor_id INTEGER REFERENCES investor(id);
ALTER TABLE notification_log ADD COLUMN f13_period TEXT;

-- One row per investor and 13F period. status/deadline/expected_filers_json are filled by B4.
CREATE TABLE f13_period (
  investor_id INTEGER NOT NULL REFERENCES investor(id),
  period TEXT NOT NULL,
  status TEXT,
  deadline TEXT,
  expected_filers_json TEXT,
  completed_at TEXT,
  total_value_usd TEXT,
  summary_sent_at TEXT,
  corrected_at TEXT,
  version INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (investor_id, period)
);

-- The investor's position per CUSIP and period: holdings summed across the investor's filer reports.
CREATE TABLE f13_position (
  investor_id INTEGER NOT NULL REFERENCES investor(id),
  period TEXT NOT NULL,
  cusip TEXT NOT NULL,
  cusip6 TEXT NOT NULL,
  issuer_cik TEXT,
  name_of_issuer TEXT NOT NULL,
  title_of_class TEXT,
  shares TEXT NOT NULL,
  value_usd TEXT NOT NULL,
  pct_of_portfolio TEXT NOT NULL,
  sources_json TEXT NOT NULL,
  PRIMARY KEY (investor_id, period, cusip)
);
CREATE INDEX f13_position_cusip6 ON f13_position (cusip6);

-- Empty until B3.
CREATE TABLE f13_change (
  investor_id INTEGER NOT NULL REFERENCES investor(id),
  period TEXT NOT NULL,
  cusip TEXT NOT NULL,
  prev_period TEXT,
  previous_cusip TEXT,
  kind TEXT NOT NULL,
  shares_prev TEXT,
  shares_now TEXT,
  shares_change TEXT,
  shares_change_pct TEXT,
  value_prev TEXT,
  value_now TEXT,
  pct_prev TEXT,
  pct_now TEXT,
  split_ratio TEXT,
  amended INTEGER NOT NULL DEFAULT 0,
  excluded INTEGER NOT NULL DEFAULT 0,
  in_summary INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (investor_id, period, cusip)
);

-- Empty until B4.
CREATE TABLE f13_filer_issue (
  id INTEGER PRIMARY KEY,
  investor_id INTEGER NOT NULL REFERENCES investor(id),
  filer_cik TEXT NOT NULL,
  period TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('13f_missing', 'reported_by_unfollowed')),
  detail_json TEXT,
  detected_at TEXT NOT NULL,
  resolved_at TEXT,
  resolution TEXT CHECK (resolution IN ('added_filer', 'retired', 'ignored'))
);
CREATE INDEX f13_filer_issue_investor ON f13_filer_issue (investor_id, period);
