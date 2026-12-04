-- 0013: price bars keep the raw close and the split factor; adjusted closes are computed locally (splits only).
-- Existing rows held dividend-adjusted closes from the mock provider and cannot be converted, so they are dropped
-- and every ticker refetches once, on its next need.
DROP TABLE price_bar;
CREATE TABLE price_bar (
  ticker TEXT NOT NULL,
  date TEXT NOT NULL,
  close_raw TEXT NOT NULL,
  split_factor TEXT NOT NULL DEFAULT '1',
  source TEXT NOT NULL,
  PRIMARY KEY (ticker, date)
);
DELETE FROM price_fetch;

-- A provider-wide pause (a 429 despite the guard): no request until this UTC instant. Stored, so a restart respects it.
CREATE TABLE price_cooldown (
  provider TEXT PRIMARY KEY,
  until_utc TEXT NOT NULL
);

-- Distinct tickers requested per provider and UTC month (a live provider's monthly ticker limit; display only).
CREATE TABLE price_ticker_month (
  month_utc TEXT NOT NULL,
  provider TEXT NOT NULL,
  ticker TEXT NOT NULL,
  PRIMARY KEY (month_utc, provider, ticker)
);
