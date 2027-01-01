# Changelog

## [Unreleased]

## [0.8.2] - (unreleased)

A 13D/A that takes a stake below 5% now says so in the push title ("exit, now below 5% (6.28% → 4.53%)"). Watchlist, Signals and the ticker page show a company's exchange-listed ticker (TSM, also TSMWF). The ticker page groups each month's employee stock purchase plan buys into one line and tags buys made in American Depositary Shares. No setting, database or API change.

## [0.8.1] - 2026-12-25

Ready-made Docker images for Intel/AMD and ARM at `ghcr.io/sm4527/signalprism`, with the sample data included, and `docker/compose.quickstart.yml` to try it without cloning or building. No change to the app itself.

## [0.8.0] - 2026-12-23

Dark mode: a button in the top bar switches between Light, Dark and System, with the same colours as FolioPrism 1.6.0. Light stays the default; the choice is saved in the browser. The "via funds" chip on the Watchlist is readable in light mode again. No setting, database or API change.

## [0.7.2] - 2026-12-19

SignalPrism now uses FolioPrism's lighter colours and type, so the Prism apps share one look. /api/mcp/changes rows carry final and filers, so prism-mcp's all-investors view can say when a quarter is provisional and name a missing filer.

## [0.7.1] - 2026-12-18

13F notices with an empty summary section are now read instead of failing; filings that failed to parse are retried by backfill:13f (always) and by the poll (at most once per 24 hours per filing). Migration 0034 adds `filer_parse_error.retried_at`; existing rows keep their data and read as never retried.

## [0.7.0] - 2026-12-18

13F quarter-over-quarter changes. Needs prism-mcp 0.10.2 (the added fields and `ChangeItem.note`) and 0.11.0 for the new tool. Migrations 0030 to 0033 are one-way: back up the database first. **Nothing sends on upgrade.** Every 13F period from 2022-12-31 is kept with all its rows (put/call and PRN rows included, never counted), and per investor and quarter the positions are summed across its filers with 13F-HR/A amendments merged (a RESTATEMENT replaces, NEW HOLDINGS adds) and 13F-NT notices counted as filed. A quarter is `complete`, `waiting` (deadline: 45 days after quarter end, rolled past weekends and federal holidays, plus 3 business days), `filer_missing` or `no_previous`; a missing filer is flagged on the Investors tab with **Retired for 13F from**, **Ignore for this period** and **Add filer** (prefills the Edit form; saving a filer that a flag names closes it), and its positions read "not reported", never "exited". Each quarter is diffed against the previous one (new, added, trimmed, exited, unchanged from shares, never value), with splits detected from the filings' implied prices ("split-adjusted 10-for-1"), CUSIP changes paired by issuer or name, a value-units flag, and a "not final" mark while the previous quarter is incomplete. The Investor page gains the changes table (chips, period picker, status line, options rows, parse warnings), the Investors tab a "Latest changes" column, Status a "13F wave" panel and the Big investors card a change line. One summary per investor and quarter (and a correction when an amendment or resolution changes it) goes out through the usual quiet hours, digest, cap and dedup, set by `INVESTOR_13F_SUMMARY_MODE` (off, digest, push; default digest; also on Rules): only for a final diff completed by a live poll or a resolution, from a filing at most 14 days old, never in mock mode, never from a backfill, migration or recompute, and never for an excluded issuer; each line carries its note ("(CUSIP changed)", "(split-adjusted 10-for-1)", "(check: possible split)") and the last line reads "As of <period>, filed <date>[, amended <date>]". New API fields on `/investor/[slug]` (`f13Period`, `changes`, `optionRowsCount`, stakes `filerCik`), `/investors` (`latestChanges`, `filerIssues`), `/ticker/[symbol]` (`change`) and `/status` (`investors.f13`), `note` on a change item, and two endpoints, `/api/mcp/investor/[slug]/changes` and `/api/mcp/changes`. New scripts: `npm run backfill:13f` and `npm run f13:summary` (read only). The sample stack gains a synthetic investor, "Sample Splits Fund", that shows every note.

## [0.6.2] - 2026-12-16

Scheduler and stake-chain fixes, and a one-off rescore. No API shape change, so no prism-mcp release is needed. Migrations 0028 and 0029.

- **Scheduler on the wall clock:** a restart had killed a poll mid-run and left an open, empty run row. One tick a minute now decides from the stored history whether a poll is due (last poll start plus 30 minutes in the weekday 06:00-22:30 ET window, 3 hours otherwise, never earlier than a stored SEC pause), so polls catch up once after sleep or downtime instead of drifting. The tick also refreshes the scheduler lock, so `poll:now` works right after waking. A second start does nothing, and a run is written only when a poll actually starts.
- **Interrupted runs:** SIGTERM/SIGINT marks a running poll `interrupted` before the lock is released, and a new process closes orphaned open rows the same way (migration 0028, which also closes rows already left open). Interrupted runs show as "interrupted" in Recent runs and do not count as the last poll or delay the next one.
- **Status:** "Next poll due" (live mode), and "caught up after a gap of X h" after a long gap.
- **Stake chains follow people:** a chain is the same investor, issuer and class (full CUSIP, or the investor's only known CUSIP for the issuer when a filing has none, else the class title) with overlapping reporting persons (CIK, else normalized name), ordered by filing date, event date, accession. Same-day filings by different holders no longer chain to each other, and a blank CUSIP no longer splits one holder's filings. A stake is open when the latest filing of any chain on the issuer is 5% or more, and a filing is superseded by any later filing that shares a reporting person, so a stake that was exited no longer shows as open. The same function drives the previous %, open stakes, the badge and the API. Migration 0029 recomputes the stored previous %; it never alerts and changes no badge.
- **`npm run rescore:remarks`:** re-reads the roles of older "See Remarks" filings from `<remarks>` (re-fetching them from SEC by accession) and rescores the issuer. `--dry-run`, `--limit`, `--accession`. It never pushes: no alert is evaluated and no notification is written, `officer_title_raw` stays as filed, and it stops and reports if a score or cluster would move for any reason other than the role.
- **Cluster alert gate:** a cluster that was marked as already announced without any notification (the rescore does this for clusters it creates or grows) pushes only when its insider count grows or a signal of the filing being processed is in it. New clusters and clusters that have been pushed follow the existing rules, including the 60-day insider memory.

## [0.6.1] - 2026-12-12

Fixes for followed investors and one Form 4 gap, found checking 0.6.0 on a real watch list. Needs prism-mcp 0.10.0 or later.

- **Latest 13F per investor:** the investor's latest period is the newest across all its filers; every filer's filing at that period counts and is summed, a filer whose newest filing is older is not latest. A moved filer no longer leaves two "latest" 13Fs. Migration 0024 recomputes.
- **Tickers not on your watch list:** `/api/mcp/ticker/[symbol]` answers 200 with `tracked: false` and the Big investors card for a ticker held in a followed 13F or stake (else 404 as before); the Ticker page shows the same. `tracked` is on every ticker response.
- **Pin and Override check the name:** a pin whose SEC name differs from the 13F name asks for "Save anyway" first; an unknown ticker is refused with a clear message.
- **One ticker label per company:** CUSIP and stake tickers use the exchange-listed ticker (as price lookups do) and unresolved issuers show "(unresolved)". `npm run relabel:cusip` (`--dry-run`) recomputes stored non-manual rows; manual pins stay.
- **Previous % from the same filer:** the stake chain is per filer, issuer and class; `open` (issuer-level) is on every stake row; the 13D/A threshold input is fixed, thresholds unchanged. Migration 0025 recomputes stored values and never alerts.
- **Investors page:** Confirm, Pin, Override, Exclude and Remove return to their section; unresolved CUSIPs can be dismissed (and restored) until a newer 13F period holds them (migration 0026).
- **Class A purchases (Part 7):** Class A shares, such as Berkshire's, are reported in the derivative table and were skipped. A Table II code P line of an equity class (no conversion price, exercise or expiration date, footnote says it is convertible into shares) now makes a signal, with `security_class` ("Class A"; migration 0027). "See Remarks" officer titles are read from `<remarks>`, so the officer's real title (e.g. CEO or CFO) is used for scoring and rules. `npm run backfill:table2` (`--dry-run`, `--limit`, `--accession`) adds the missed signals; a backfilled signal never pushes. Table II sales are still ignored.
- **API:** `tracked` (ticker), `open` (stakes), `security_class` (signals). Fixtures in `tests/fixtures/mcp` are regenerated.
- **Prices:** Prices show two decimals with thousands separators (e.g. $701,428.58).

## [0.6.0] - 2026-12-10

Followed investors (M10): 13D/13G stakes, Form 4 trades and latest 13F of a short list of big investors, with a Superinvestor badge.

- **Screens:** an **Investors** tab (investors, filer CIKs, enabled toggle, latest 13F, open stakes, last activity; add and edit investors; excluded issuers by ticker or CUSIP with unresolved ones listed; unresolved CUSIPs to pin and name matches to confirm), an **Investor page** (stakes timeline, Form 4 trades, latest 13F holdings, "On your list" and "Excluded" markers, a note for an unapplied NEW HOLDINGS amendment), a **Big investors** card on the Ticker page, a **Superinvestor** badge (names in a tooltip) and a **Source** filter on Signals (default watch list, so the home page is unchanged), an **Investor alerts** section on Rules (`INVESTOR_F4_MIN_VALUE`, the 13D/A threshold, `INVESTOR_13G_MODE`) and a Followed investors section on Status.
- **API:** `/api/mcp/investors` and `/api/mcp/investor/[slug]`; `source`, `investor_id`, `superinvestor` on signals (and `filters.source`, `source=watchlist|investor|all`); `investors` on `/ticker/[symbol]` (a followed-only issuer is 404 unless `source=all`) and on `/status`. **Requires the prism-mcp acceptance release** (its schema for SignalPrism is strict). Shapes and the casing rule: `.notes/contract-m10.md`; snapshot tests in `tests/mcp/investors.test.ts`.
- "Watched only" on Signals (and `watchedOnly` in the API) applies to the watch-list source only; with Source: Investors or All it is ignored, and the checkbox is shown disabled with a tooltip.
- Adding an investor or a filer starts a fresh backfill that never pushes; disabling and enabling does not repeat it.
- `scripts/capture-mcp-fixtures.sh` also captures `investors`, `investor/sample-activist`, `signals?source=all` and `ticker/SMPLX?source=all`; `tests/fixtures/mcp` carries the new fields.

## [0.5.0] - 2026-12-06

Returns after filing: the 30- and 90-day **price return** after each filing against SPY, shown, never scored, never in pushes.

- Migrations 0019 (`signal_return`) and 0020 (`returns_run`, the run log and run lock). A daily fill job at 05:30 ET under the scheduler lock, and `npm run fill:returns` (`--dry-run`, `--limit`, `--max-new-tickers`, `--ticker`, `--recompute`). It reuses the price provider, `price_bar` cache and the Tiingo guards and leaves 100 monthly unique tickers unused. Settings: `RETURN_HORIZONS` (30,90), `RETURN_BENCHMARK` (SPY), `RETURNS_JOB_BUDGET_MS`.
- Signals: optional "30d vs SPY" / "90d vs SPY" columns (off by default). Ticker page: a returns line per signal. Status: counts, last fill run, SPY's latest bar and a Score check (median excess and share beating SPY by score band, cluster and role; fewer than 10 signals shows "too few").
- API: `returns` on `/api/mcp/signals` and `/api/mcp/ticker/[symbol]` (plan section 8, camelCase), `returns` counts on `/api/mcp/status`. **Requires prism-mcp 0.7.4+**: a pending horizon before the first close after the filing has `baseDate` and `targetDate` null, which earlier versions reject. `tests/fixtures/mcp` carries the new fields.
- Stored and printed error classes now use `error.name`, so a production build no longer stores `facts:u` or `price::not_found`; Status tidies old stored values.
- Sample stack: a fourth aged synthetic filing (JNPR) so the Score check shows numbers; `npm run shots` now sets `SHOTS=1`, and two new screenshots.

## [0.4.1] - 2026-12-05

Script fixes and a "via funds" marker on the Watchlist.

- `scripts/personal-restart.sh` now runs `down` and then `up -d --build` (never `-v`, never touches `data/local`). Every `scripts/*.sh` changes to the repo root first, so each works from any folder.
- Watchlist and Ticker pages: a small dashed "via funds" marker next to the source chips for a company with `in_funds_exposure` set and `in_funds` not set (tooltip: "Held through your funds (found by FolioPrism's exposure lookup)"). Display only: sources, the watch list, `active`, polling and the API are unchanged.

## [0.4.0] - 2026-12-05

"Held via funds" labels now cover stocks beyond FolioPrism's Top 50.

- After the Top 50 map is built, each FolioPrism refresh (start, daily, the Watchlist button) calls FolioPrism's `GET /api/exposure` once, in chunks of 100, for watch-list stocks that are not held directly and not in the top 25 via funds. A stock at or above `FUND_EXPOSURE_MIN_PCT` (default `0.01`, percent of portfolio) is labelled "via funds" on signals, clusters and pushes (★ / detail hint). Labels only: the watch list, `active`, EDGAR polling and the score are unchanged. A ticker added by hand is labelled at the next refresh.
- Migration 0018 adds the boolean `company.in_funds_exposure`, used only for labels. No percentage is stored, logged, pushed or written to `notification_log`.
- FolioPrism older than 1.5.0 (404) or unreachable: Top 50 behaviour, existing flags are left as they were, one log line per refresh.
- `/api/mcp/status` adds `folioprismExposure`: `"available"`, `"unavailable"` or `"not_configured"`. **Requires prism-mcp 0.5.4+** (its schema for SignalPrism is strict). The Status page shows one "Exposure lookup" line. `tests/fixtures/mcp/status.json` has the field.
- Round trips show "—" instead of the buy-side holdings increase in the Signals Increase column and on the Ticker page signal line, and the score breakdown text hides the holdings-increase factor (the round-trip penalty stays) with a short note saying so. Stored score and the MCP API are unchanged.

## [0.3.3] - 2026-12-04

Shares on cluster members.

- `/api/mcp/clusters` and the `clusters` inside `/api/mcp/ticker/[symbol]` now give each member a `shares` field: the insider's shares bought, a decimal string summed the same way as `signal.shares`. The schema marks it optional, but the server always sends it. The Ticker page cluster list is a one-line summary per cluster with no member rows, so it shows no shares.
- **Requires prism-mcp 0.5.3+ for cluster tools; older prism-mcp fails with a format mismatch.** Its schemas for SignalPrism are strict, so the new key is rejected, the same way `include_round_trips` was in 0.3.2. prism-mcp is a separate repository.
- `tests/fixtures/mcp/clusters.json` is recaptured with the field.

## [0.3.2] - 2026-12-04

Round trips: a same-day buy and sale in one filing (market-making or a hedge, such as a 10% owner buying and selling about the same shares) is no longer treated as a conviction buy. Plan buys and enrichment are unchanged.

- A signal is a round trip when the shares the insider sold on the buys' dates (Table I, code S, same security; an S line without a price still counts) are at least `ROUND_TRIP_MIN_RATIO` (0.9, in `src/lib/signals/score-config.ts`) of the shares bought. Any role. `sold_same_day_shares` is stored on every signal ("0" when none), so a partial sale shows how much was sold.
- Effects: score −3 as its own line ("round trip"); never matches an alert rule, so no push, held row or digest entry; never counts toward a cluster; does not count as an earlier buy, so a later real buy by the same person keeps its first-buy points.
- Signals page: a muted "Round trip" badge, rows hidden by default behind a "Show round trips" toggle (`rt=1`); the Ticker page lists them with the shares sold.
- `/api/mcp/signals`: every signal has `round_trip` and `sold_same_day_shares`; round trips are left out unless `includeRoundTrips=true` (echoed as `include_round_trips` in `filters`; new `round-trip` badge). `/api/mcp/ticker/[symbol]` keeps them, flagged, with `round_trip_count`. `/api/mcp/clusters` is unchanged (clusters never contain round trips). prism-mcp tool descriptions and PrismBrief are separate repositories and still need the new fields mentioned.
- A 4/A recomputes the flag from its own lines and supersedes as before: adding the sale flags the signal without a new push; removing it makes the signal alertable as new.
- Migration 0017 adds `signal.round_trip` and `signal.sold_same_day_shares`. At first start after upgrading, existing signals are flagged from the stored lines, then clusters and scores of the affected companies are recomputed (no SEC request; no alert is evaluated, queued or sent, and `notification_log` is untouched).
- Sample stack: two made-up fixtures (`synthetic_round_trip_10pct`, `synthetic_partial_sale`); `scripts/capture-mcp-fixtures.sh` also captures `signals-with-round-trips.json`.

- Startup log: an unrecognised `PRICE_PROVIDER` value is never printed (a pasted API key would have shown up in the "not implemented" note). The note now reads "PRICE_PROVIDER is not a supported provider (supported: tiingo)"; only `none`, `mock` and `tiingo` are ever named. Fixes CodeQL alert js/clear-text-logging (#4).

## [0.3.1] - 2026-12-04

Fixes found on real filings: closed-end funds, a foreign issuer and plan buys. Shown, never scored; alerts and rules are unchanged.

- SEC's companyfacts answering 404 (closed-end funds such as FMN, LEO, DSM, NAD) is now a final answer, not a failure: the fundamentals half is "not applicable" (reason `no_sec_facts`), so an otherwise-ok row is `ok`. The 404 is cached per CIK for 30 days (no retries, no sweep, no 30-minute cool-down loop). Card text: "SEC has no financial data for this issuer (common for funds)". Migration 0014 remembers the CIKs of rows that failed on a 404 and deletes those rows; `npm run enrich:missing` re-enriches them without a SEC request.
- Foreign issuers: companyfacts with no us-gaap EPS or equity but with `ifrs-full` facts or non-USD units get reason `foreign_filer_unsupported` and the card text "Reports under IFRS in a non-US currency; P/E and P/B not computed". No currency conversion. Cached facts from 0.3.0 that hold no tags are fetched once more so they can be recognised.
- Prices for an issuer with several tickers (an ADR and its OTC line, such as TSM and TSMWF) are looked up under the exchange-listed one. The exchange comes from SEC's `company_tickers_exchange.json`, fetched with the same User-Agent and limiter on the weekly ticker-map refresh (one more request a week); tickers that file does not list fall back to "five letters ending in F or Y are OTC". The card shows the priced ticker.
- Plan buys (10b5-1, ESPP, DRIP, 401(k)) are no longer enriched: no row, no SEC or price request, no MCP enrichment. The card shows "Plan purchase: valuation not computed". `enrich:missing` no longer counts or estimates them; migration 0014 removes their existing rows.
- Signals: optional "P/E (buy)" column (price the insider paid over trailing EPS), hidden by default, same remembered-columns cookie.
- Status: the Pushover line shows the next monthly reset, never a date in the past.
- P/E, P/B, "% vs 200-day average" and "position in 52-week range" are stored with exactly 4 decimals ("12.0000", not "12"). Prices, averages and book value per share are unchanged; `signal.pct_increase` is unchanged.
- `npm run enrich:missing -- --refresh-fundamentals <TICKER|all>` recomputes only the fundamentals half of existing non-plan rows under the current rules (cached facts; companyfacts is fetched again only for an issuer whose cache is due). Stored price fields, the price half and `as_of` are untouched. `--dry-run` lists the rows and the estimated SEC requests. Run it after upgrading so rows enriched under 0.3.0 pick up the new fund and foreign-filer rules.
- `enrich:missing` counts plan purchases on their own line ("N plan purchases skipped") instead of in "missing in all".
- Migration 0015 rewrites stored P/E, P/B, % vs 200-day average and 52-week position strings to 4 decimals (pure string rewrite with decimal.js, no fetch, NULLs unchanged).
- Ticker lookup: the Ticker page and `GET /api/mcp/ticker/[symbol]` use one resolver that also finds a company that has left the watch list, as long as it has a stored signal (filed under the ticker, or carrying it as the company's own ticker, which covers funds whose filings omit the trading symbol), and another ticker of a watched issuer (an ADR and its OTC line) through the ticker map. Before, only companies active on the watch list resolved (the same in 0.3.0), so FolioPrism dropping a holding turned its tickers into 404s. Unknown tickers still 404. On an upgraded live database the exchange list is loaded once in the background at start when empty; ticker lookup never depends on it.
- Weekly retention used to delete the `company` row of a company inactive for 90 days while keeping its signals, so the Ticker page and `/api/mcp/ticker` had no row to describe (FMN and NMCO). It now keeps the row, inactive, while any signal or filing still points at it, and deletes it only when nothing does. Migration 0016 recreates the missing rows from `ticker_map` (or the latest filing's ticker), inactive with no source flags, from local data only. The Ticker page and the MCP route also describe an issuer with signals but no company row from `ticker_map`, so a ticker with signals no longer 404s.
- `.env.example` lists every setting with safe placeholders.

## [0.3.0] - 2026-12-03

Enrichment: price and valuation context for every signal. Shown, never scored; alerts and rules are unchanged.

- Fundamentals from SEC XBRL company facts (TTM EPS with Q4 derived when needed, equity and shares, book value per share), cached per company and refreshed only when a new 10-Q or 10-K appears.
- Prices from your own Tiingo key (`PRICE_PROVIDER=tiingo`, `PRICE_API_KEY`): raw closes stored with split factors and adjusted locally, a bar cache, hourly, daily and monthly guards for the free tier, a persisted cool-down. No key means the price half is skipped, never an error.
- Valuation card on the Ticker page, optional P/E and vs 200-DMA columns on Signals (hidden by default), a valuation line in Pushover alerts, enrichment and price-provider state on Status, enrichment fields in `/api/mcp/*`.
- Signals filed more than `ENRICH_PRICE_WINDOW_DAYS` (default 7) days before enrichment get no price half. New settings: `ENRICH_ENABLED`, `ENRICH_TIMEOUT_MS`, `ENRICH_POLL_BUDGET_MS`, `ENRICH_PRICE_WINDOW_DAYS`, `PRICE_PROVIDER`, `PRICE_API_KEY`.
- `npm run enrich:missing` / `scripts/enrich-missing.ts`: enrich live signals that have no enrichment row (`--dry-run` lists what it would do and the estimated SEC and price requests; `--limit N`, default 25). Runs inside the container like `watch-add`; copied into the image.
- The sample stack now rebuilds its database from the fixtures on every start (mock mode only; never a database under a `local` folder, a live-mode one or an unmarked one with filings), so it always matches the current fixtures. Sample EPS values give plausible P/E ratios (9 to 28) and the sample prices are anchored to the seeded buys.
- Library imports under `src/lib` are now relative, so scripts run under plain `node`.
- README: Enrichment section and the new settings; refreshed screenshots.

## [0.2.0] - 2026-11-28

- Blue "Personal" badge in the nav when `DATA_MODE=live`; the SAMPLE DATA banner is mock-only.
- `GET /api/mcp/status` gains a top-level `last_success_at`: when the latest poll run that finished and mostly worked (`errors = 0` or `errors < requests`) ended, or null. Existing fields are unchanged.
- The sample stack rebuilds its two poll runs on every startup, relative to now, so status looks healthy while mock mode never polls.

## [0.1.0] - 2026-11-27

First release: a self-hosted Form 4 tracker for a personal watch list.

- Form 4 parser (zod-validated, parse errors never crash a poll), role normalizer and signal math with real and synthetic fixtures for every edge case.
- Signals: one per insider per filing from open-market purchases only; deterministic score with stored breakdown; 30-day clusters; plan-buy detection (10b5-1, ESPP, DRIP, 401(k)); amendments supersede earlier signals.
- SQLite storage with plain SQL migrations, WAL, and an in-process scheduler guarded by a lock row.
- Live poller: per-company submissions, shared 8 req/s limiter, declared User-Agent, backoff, 1 h pause on repeated 403, 13-month first-run history.
- Screens: Signals, Watchlist, Ticker, Rules, Status; dark-mode first, SAMPLE DATA banner on the sample stack.
- FolioPrism bridge: watch list from holdings and funds, held badges, host allowlist.
- Alerts: default CEO/CFO rule, Pushover client, quiet hours, digest, daily cap, deduplication, at-least-once outbox, test push.
- Read-only loopback API for Prism MCP: `/api/mcp/signals`, `/clusters`, `/ticker/[symbol]`, `/status`.
- Weekly retention of poll runs, failed fetches, notifications, audit lines and inactive companies.
- Docker Compose sample stack (port 8500, mock data) and separate personal stack; privacy scan and pre-push hook.
