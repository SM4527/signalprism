-- 0.6.1: a CUSIP the user dismissed from the Unresolved list (a delisted issuer, an ETF: nothing to pin). It stays hidden
-- until a latest 13F with a newer period holds it again. Per cusip6, not per investor.
CREATE TABLE cusip_dismissal (
  cusip6 TEXT PRIMARY KEY,
  dismissed_at TEXT NOT NULL,
  period_of_report TEXT NOT NULL
);
