-- v0.5.0 (4a): returns after filing. One row per eligible signal and horizon; decimals and dates are TEXT.
-- Closes are kept for display and audit only and are never reused in a later calculation: every computation
-- reads base and horizon closes from one getBars call. `error` holds a short error class only.
-- Superseded, round-trip and plan-purchase signals get no row.

CREATE TABLE signal_return (
  signal_id INTEGER NOT NULL REFERENCES signal(id),
  horizon_days INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('pending', 'ok', 'unavailable')),
  reason TEXT CHECK (reason IN ('no_price_ticker', 'not_found', 'out_of_range', 'no_bars_after', 'missing_bar')),
  ticker TEXT,
  base_date TEXT,
  base_close TEXT,
  target_date TEXT,
  price_date TEXT,
  close TEXT,
  bench_ticker TEXT,
  bench_base_close TEXT,
  bench_close TEXT,
  ret_pct TEXT,
  bench_ret_pct TEXT,
  excess_pp TEXT,
  computed_at TEXT,
  error TEXT,
  PRIMARY KEY (signal_id, horizon_days),
  CHECK ((status = 'unavailable') = (reason IS NOT NULL))
);

CREATE INDEX signal_return_status ON signal_return (status, ticker);
