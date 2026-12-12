# Returns after filing

[← Back to README](../README.md)

For each signal, SignalPrism shows the stock's **price return** 30 and 90 days after the filing, next to SPY's over the same dates, as excess in percentage points. The base is the first close after the filing; each horizon is the last close on or before base + N calendar days; a horizon stays pending until both the stock and SPY have that bar. Prices are split-adjusted and **dividends are excluded on both sides**, so it is a price return, not a total return.

- **Where:** optional "30d vs SPY" and "90d vs SPY" columns on Signals (off by default), a line per signal on the Ticker page, and counts plus a **Score check** on Status (median excess and share beating SPY by score band, cluster and role; a group with fewer than 10 signals says "too few").
- **Shown, never scored:** returns are not part of the score and never appear in alerts.
- **Small samples; not a prediction.** These are past returns of a handful of filings. Plan buys, round trips and superseded filings get none.
- **Free data only:** it reuses the price provider and caps of the valuation feature (a daily job at 05:30 ET, or `npm run fill:returns`); the sample stack uses made-up mock prices.
- **API:** `/api/mcp/signals`, `/ticker/[symbol]` and `/status` carry `returns` ([details](docs/API.md)). **Needs prism-mcp 0.7.4+** (pending horizons before the first close have null `baseDate` and `targetDate`).

[Signals with the returns columns](screenshots/signals-returns.png)

[Score check on the Status page](screenshots/score-check.png)

*Synthetic sample data: the numbers are illustrative only.*
