# Signals, scoring and alerts

[← Back to README](../README.md)

## Signals and scoring

- **Signals:** one signal per insider per filing, from non-derivative open-market purchases only. Option exercises, grants, conversions and tax withholdings are stored for audit, never alerted. Plan buys (10b5-1, ESPP, DRIP, 401(k)) are shown with a badge but never alerted or clustered. Round trips are flagged the same way (see below).
- **Class A purchases (0.6.1):** a company that reports a convertible share class in the derivative table (such as Berkshire's Class A) used to be skipped. A Table II code P line now counts as a purchase when it is acquired, has shares and a price above zero, has no conversion or exercise price, exercise date or expiration date, is an equity class (not an option, warrant, note, unit, right or preferred) and a footnote says it converts into shares. The signal shows its class (`security_class`, "Class A"). Class A and Class B tickers share one company page. An officer filed as "See Remarks" takes the title from the filing's remarks, so a CEO or CFO there matches the alert rule. Table II sales are still ignored. `npm run backfill:table2` (`--dry-run`) adds signals missed before 0.6.1; a backfilled signal never alerts.
- **Score:** deterministic, with its breakdown shown.
- **Clusters:** 2+ insiders within 30 days, at least one an officer.
- **Listed ticker:** the Watchlist, Signals and Ticker pages show a company's exchange-listed ticker (TSM, also TSMWF). This is for display only: the API, pushes and stored data keep the ticker the company was added with.
- **ESPP groups:** on the Ticker page, two or more ESPP plan buys with transaction dates in the same month collapse into one line with the number of buys, the insiders (joint filers once) and the total value. There is no share total, since a month can mix American Depositary Shares and ordinary shares.
- **ADS tag:** on the Ticker page, a buy whose security title says American Depositary Shares or Receipts (ADS, ADR) is tagged `ADS`, or `ADS + ordinary` when the same signal also bought ordinary shares. Footnotes are not read for this. One ADS can stand for several ordinary shares.

Limitations:

- Form 4 only; no 13F, no market-wide discovery.
- A 13-month history window.
- Plan buys (10b5-1, ESPP, DRIP, 401(k)) are shown but never alerted.
- "Held now" reflects current holdings, so older signals show today's holdings.
- Foreign private issuers rarely file Form 4, so they rarely show up; when they do, P/E and P/B are not computed.
- Valuation context only: no price-performance tracking yet, and EPS is as filed (no adjustments).

<details>
<summary>More screenshots</summary>

![Ticker page](screenshots/ticker.png)

![Watchlist](screenshots/watchlist.png)

![Rules](screenshots/rules.png)

![Status](screenshots/status.png)

</details>

## Round trips

A purchase offset by a same-day sale in the same filing (market-making or a hedge, such as a 10% owner buying and selling about the same shares) is not a conviction buy. A signal is a round trip when the shares the insider sold on the buys' dates (Table I, code S, same security; a sale without a price still counts) are at least 90% of the shares bought (`ROUND_TRIP_MIN_RATIO` in `src/lib/signals/score-config.ts`), for any role. `sold_same_day_shares` is stored on every signal.

- Score -3 as its own line; never matches an alert rule (no push, held row or digest entry); never counts toward a cluster or as an earlier buy.
- The Signals page shows a muted "Round trip" badge and hides these rows behind the "Show round trips" toggle (`rt=1`); the Ticker page lists them with the shares sold.
- A 4/A recomputes the flag from its own lines.

## Alert rules and Pushover

A new CEO or CFO buy (default: at least $100K or a 10% holdings increase, not late, not a plan buy), or a cluster that gains an insider, is queued as a notification; the scheduler's lock holder sends it. Alerts never fire for history: a company's first poll and any filing more than 3 days old at ingest are recorded only. Quiet hours (ET) delay everything; the daily cap (default 10) sends the rest in one summary the next morning; an optional daily digest bundles the non-urgent ones. Everything is on the Rules page (edits are loopback-only POST forms), with "Send test push". Status shows Pushover usage from the API's limit headers, with the next monthly reset date.

Set `PUSHOVER_APP_TOKEN` and `PUSHOVER_USER_KEY` in `.env.personal` (never committed). Without them, or on the sample stack, nothing is sent: the sample stack logs the would-be messages. `PUSH_PORTFOLIO_HINT` (`off`, `flag`, `detail`) seeds the Rules page setting; default `off`. Delivery is at-least-once: a crash during a request can repeat a push, never lose one.

## SEC access and rate limits

Source is SEC EDGAR only (submissions JSON, Form 4 XML, company facts and the ticker files); no third-party sites are scraped. Prices, when enabled, come from your own Tiingo key.

Every request carries a declared `SEC_USER_AGENT` (live mode refuses to start without it), all requests share one limiter at 8 requests per second, 429/403/503 answers back off exponentially, and repeated 403s pause polling for an hour and show a banner.
