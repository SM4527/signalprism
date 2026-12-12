# SignalPrism

[![release](https://img.shields.io/github/v/release/SM4527/signalprism?label=release&color=orange)](https://github.com/SM4527/signalprism/releases)
[![ci](https://img.shields.io/github/actions/workflow/status/SM4527/signalprism/ci.yml?branch=main&label=ci&logo=github)](https://github.com/SM4527/signalprism/actions/workflows/ci.yml)
[![license](https://img.shields.io/github/license/SM4527/signalprism?label=license&color=yellow)](LICENSE)

**Get a phone alert when a CEO or CFO buys $100K+ of their own company's stock.**

SignalPrism is a self-hosted SEC Form 4 tracker for your own watch list. It polls SEC EDGAR, keeps only real open-market purchases, scores them, spots cluster buying, and pushes the ones that matter to your phone through Pushover. No third-party data sites, no account, data stays on your machine.

![Signals list on the sample stack](docs/demo.gif)

*Made-up sample data on the sample stack, not real filings or holdings.*

## Try it in 60 seconds

Needs Docker with Compose (on Windows, use Git Bash or WSL).

```bash
git clone https://github.com/SM4527/signalprism.git
cd signalprism
./scripts/start.sh        # builds and starts the sample stack
```

Open **http://127.0.0.1:8500**. Sample signals, clusters and valuations are already loaded. The sample stack runs entirely on fixtures: it never calls SEC, Pushover or a price provider, and needs no keys.

## What you get

- **Signals that mean something:** open-market purchases (code P) only. Option exercises, grants and tax withholdings are left out; plan buys (10b5-1, ESPP, DRIP, 401(k)) and same-day round trips are flagged and never alerted. [How scoring works →](docs/SIGNALS.md)
- **A score with its breakdown:** deterministic, so you can see why a buy ranks where it does.
- **Cluster buying:** two or more insiders buying within 30 days, at least one an officer.
- **Phone alerts:** by default a CEO or CFO buy of at least $100K or a 10% holdings increase, with quiet hours, a daily cap and an optional digest. Never alerts on old history.
- **Returns after filing:** 30- and 90-day price return against SPY for each signal, with a Score check. Shown, never scored. [Details →](#returns-after-filing)
- **Followed investors:** follow a short list of big investors by filer CIK (13D/13G stakes, their Form 4 trades, their latest 13F), with a Superinvestor badge on insider signals. [Details →](#followed-investors)
- **Valuation context:** P/E now and at the insider's price, distance from the 200-day average, and the 52-week range, from SEC XBRL data plus an optional free Tiingo key. Shown, never scored. [Valuation details →](docs/ENRICHMENT.md)
- **Portfolio-aware with [FolioPrism](https://github.com/SM4527/folioprism):** builds the watch list from your holdings and marks signals in stocks you own, directly or through funds.

<details>
<summary>More screenshots</summary>

![Ticker page](docs/screenshots/ticker.png)

![Valuation card on the Ticker page](docs/screenshots/valuation-card.png)

![Watchlist](docs/screenshots/watchlist.png)

![Rules](docs/screenshots/rules.png)

![Status](docs/screenshots/status.png)

</details>

## Use it with live SEC data

Live data runs in a separate **personal stack** with its own database, on a port you pick with `PERSONAL_PORT` (8510 is a good choice). The sample stack is never touched.

1. Create `.env.personal` in the repo root (never committed) with at least your SEC contact, which SEC requires on every request:

   ```ini
   PERSONAL_PORT=<port>
   SEC_USER_AGENT="Your Name your@email.example"
   PUSHOVER_APP_TOKEN=...   # optional: phone alerts
   PUSHOVER_USER_KEY=...
   ```

2. Start it and add the companies you follow:

   ```bash
   git config core.hooksPath scripts/hooks   # once: pre-push guard against committing private data
   ./scripts/personal-start.sh
   docker compose --env-file .env.personal -p signalprism-personal -f docker/compose.personal.yml exec app node scripts/watch-add.ts AAPL MSFT
   ```

Or point it at FolioPrism and the watch list builds itself from your holdings. All settings, the FolioPrism link and helper scripts: [docs/CONFIGURATION.md](docs/CONFIGURATION.md).

## Privacy

- Source is SEC EDGAR only; nothing is scraped from third-party sites.
- Holdings from FolioPrism are read, never stored in dollars: only "held" flags are kept.
- Two things do leave your machine: **Pushover alerts** reveal which stocks you follow (turn on Pushover's end-to-end encryption), and **Tiingo price requests** reveal which ticker you're looking up.
- Keys and `SEC_USER_AGENT` are never logged or stored in the database. Full details: [docs/PRIVACY.md](docs/PRIVACY.md).

## How it works

```mermaid
flowchart LR
    SEC[SEC EDGAR] -->|"8 req/s, declared User-Agent"| P[Poller]
    FP[FolioPrism] -->|GET holdings| W[Watch list builder]
    W --> P
    P --> DB[(SQLite)]
    DB --> UI[Web UI]
    DB --> A[Alerts] --> PO[Pushover]
    DB --> M["/api/mcp (GET, loopback)"]
```

The poller checks every 30 minutes on weekdays (06:00–22:30 ET) and every 3 hours otherwise, at 8 requests per second with a declared User-Agent, backing off on SEC errors. Details: [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

**Tech stack:** Next.js 16 (React 19), TypeScript, Tailwind v4, shadcn/ui, SQLite (`better-sqlite3`), `zod`, Vitest and Playwright. Runs in one Docker container on Node 24.

## Returns after filing

For each signal, SignalPrism shows the stock's **price return** 30 and 90 days after the filing, next to SPY's over the same dates, as excess in percentage points. The base is the first close after the filing; each horizon is the last close on or before base + N calendar days; a horizon stays pending until both the stock and SPY have that bar. Prices are split-adjusted and **dividends are excluded on both sides**, so it is a price return, not a total return.

- **Where:** optional "30d vs SPY" and "90d vs SPY" columns on Signals (off by default), a line per signal on the Ticker page, and counts plus a **Score check** on Status (median excess and share beating SPY by score band, cluster and role; a group with fewer than 10 signals says "too few").
- **Shown, never scored:** returns are not part of the score and never appear in alerts.
- **Small samples; not a prediction.** These are past returns of a handful of filings. Plan buys, round trips and superseded filings get none.
- **Free data only:** it reuses the price provider and caps of the valuation feature (a daily job at 05:30 ET, or `npm run fill:returns`); the sample stack uses made-up mock prices.
- **API:** `/api/mcp/signals`, `/ticker/[symbol]` and `/status` carry `returns` ([details](docs/API.md)). **Needs prism-mcp 0.7.4+** (pending horizons before the first close have null `baseDate` and `targetDate`).

![Signals with the returns columns](docs/screenshots/signals-returns.png)

![Score check on the Status page](docs/screenshots/score-check.png)

*Synthetic sample data: the numbers are illustrative only.*

## Followed investors

Follow a short list of big investors by filer CIK (add them on the **Investors** tab; the sample stack ships a made-up one, "Sample Activist LP"). Everything comes from **SEC EDGAR only** (each filer's submissions list and filings), on the same `SEC_USER_AGENT`, the shared 8 requests/second limiter and the same backoff; no other site is read.

- **Schedule 13D / 13G** (the XML forms, from December 2024): stakes with percent of class and the change from the previous filing. A new 13D pushes; a 13D/A pushes at a change of 1.0 percentage point or more (or a drop below 5%); a 13G or 13G/A follows **`INVESTOR_13G_MODE`** (off, digest or push; default digest), set on Rules. Older `SC 13D`/`SC 13G` filings are listed as links only and never alert.
- **Form 4** by a followed investor as a 10% owner (open-market buys, code P, with a price) uses the same rules as every other Form 4, and pushes at **$1M or more** (`INVESTOR_F4_MIN_VALUE`). Sells are shown and never alerted. These issuers need not be on your watch list; Signals shows them under Source: Investors.
- **13F-HR** (latest period only, from 2022-12-31): holdings and percent of the reported portfolio on the Investor page, and the **Superinvestor** badge (+1 once) on a new insider signal when an enabled investor held the issuer in a 13F that ended within 135 days before the transaction, or had an open 13D/13G stake of 5% or more. 13F filings never alert.
- **13F lag and coverage:** a 13F is a **past position up to 45 days old** after the quarter ends, covers US-listed holdings an institution reports, and not shorts, cash or non-US holdings. A 13F-HR/A that adds holdings (NEW HOLDINGS) is stored, shown as a note and not merged. These are past positions, **not recommendations**.
- **CUSIP review:** 13F holdings carry CUSIPs, not tickers. SignalPrism resolves them from 13D/13G filings, then by an exact normalized name match (single match only, shown as unconfirmed). Ambiguous names stay unresolved, listed on the Investors tab, where you can pin a ticker or confirm a guess.
- **Exclusions:** per investor, by ticker or CUSIP (for example an activist's own controlled companies). Excluded filings are still stored and shown, marked "Excluded", but never alert (no push, no digest line) and never give the badge. An exclusion that cannot be resolved is listed, never dropped.
- **Latest 13F:** an investor's latest period is the newest across its filers; all filings at that period are summed. Tickers not on your watch list that a followed investor holds still open a Ticker page with the Big investors card. Pin and Override check the SEC name against the 13F name first; unresolved CUSIPs can be dismissed.
- **Backfill never pushes:** a new investor or filer is backfilled over 12 months, oldest first, silently; disabling and enabling an investor does not repeat it.
- **API:** `/api/mcp/investors`, `/investor/[slug]`, and `source`, `investor_id` and `superinvestor` on signals, `investors` on `/ticker/[symbol]` and `/status` ([details](docs/API.md)). **Needs the prism-mcp release that accepts these fields.** Only booleans (`onWatchlist`, `heldVia`) describe your holdings, never amounts.

![Investors](docs/screenshots/investors.png)

![An Investor page](docs/screenshots/investor.png)

![Big investors card on the Ticker page](docs/screenshots/big-investors.png)

![Signals with the Superinvestor badge](docs/screenshots/signals-superinvestor.png)

*Research tool, not investment advice. Filings show who held or bought what, with a delay.*

## The Prism suite

SignalPrism works alone. These sibling apps work with it:

| App | What it adds |
|---|---|
| [FolioPrism](https://github.com/SM4527/folioprism) | See your real stock exposure across all your funds; feeds SignalPrism's watch list and "held" badges. |
| [Prism MCP](https://github.com/SM4527/prism-mcp) | Ask a local or cloud AI assistant about recent insider buys through MCP. |
| [PrismBrief](https://github.com/SM4527/prismbrief) | A scheduled weekly Markdown brief of insider buys in stocks you hold. |

## Docs

- [Configuration and operations](docs/CONFIGURATION.md): settings, personal stack, watch list and FolioPrism, scripts, housekeeping, troubleshooting
- [Signals, scoring and alerts](docs/SIGNALS.md): what counts as a signal, round trips, alert rules, SEC rate limits, limitations
- [Valuation enrichment](docs/ENRICHMENT.md): the valuation card, Tiingo, `enrich-missing`, upgrade notes
- [Privacy](docs/PRIVACY.md)
- [API endpoints](docs/API.md)
- [Architecture](docs/ARCHITECTURE.md) · [Development](docs/DEVELOPMENT.md) · [Changelog](CHANGELOG.md)

## Disclaimer

A personal research tool, not investment advice. Enrichment figures (P/E, price context) are context for reading a signal, not a recommendation.

## Built with Claude Code

Plan, code and tests were written in milestone sessions with [Claude Code](https://claude.com/claude-code), each milestone planned in plan mode and reviewed before commit. Testing against real SEC filings on the personal stack drove several fixes (ESPP and DRIP plan buys, holdings reported in other accounts, share-class tickers).

## Feedback

Tried the sample stack or live SEC data? [Open an issue](https://github.com/SM4527/signalprism/issues/new/choose) to report a bug, a filing that was parsed or scored wrong (a link to the SEC filing helps most), or a feature you'd like. Please leave out your Pushover keys, your SEC contact email and, if it's private, your watch list.

If SignalPrism is useful to you, a ⭐ helps others find it.

## License

MIT. See [LICENSE](LICENSE).
