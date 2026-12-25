# SignalPrism

[![release](https://img.shields.io/github/v/release/SM4527/signalprism?label=release&color=orange)](https://github.com/SM4527/signalprism/releases)
[![ci](https://img.shields.io/github/actions/workflow/status/SM4527/signalprism/ci.yml?branch=main&label=ci&logo=github)](https://github.com/SM4527/signalprism/actions/workflows/ci.yml)
[![license](https://img.shields.io/github/license/SM4527/signalprism?label=license&color=yellow)](LICENSE)

**Get a phone alert when a CEO or CFO buys $100K+ of their own company's stock.**

SignalPrism is a self-hosted SEC Form 4 tracker for your own watch list. It polls SEC EDGAR, keeps only real open-market purchases, scores them, spots cluster buying, and pushes the ones that matter to your phone through Pushover. No third-party data sites, no account, data stays on your machine.

![Signals list on the sample stack](docs/demo.gif)

*Made-up sample data on the sample stack, not real filings or holdings.*

![Phone alert: ACMR CEO buy, $35K, holdings up 35%, score 10 with its breakdown](docs/screenshots/phone-alert.png)

*A phone alert, sent with made-up sample data. This $35K buy qualifies because it raised the CEO's holdings by 35%; the default rule is $100K or a 10% increase.*

## Try it with sample data

Needs [Docker](https://docs.docker.com/get-started/get-docker/). Works on Intel/AMD and ARM. Nothing to clone or build.

```bash
curl -fsSL -o signalprism.yml https://raw.githubusercontent.com/SM4527/signalprism/main/docker/compose.quickstart.yml
docker compose -f signalprism.yml up -d --wait
```

In Windows PowerShell, type `curl.exe` instead of `curl`.

Open **http://127.0.0.1:8500**. Sample signals, clusters and valuations are already loaded. It runs entirely on made-up sample data: it never calls SEC, Pushover or a price provider, and needs no keys. Changes you make aren't saved when it restarts.

**What to look at first:** open **ACMR** in the Signals list. Several insiders bought within a few weeks, and the page shows how each buy was scored.

Stop it with `docker compose -f signalprism.yml down`. Updating it: [Quick start image](docs/CONFIGURATION.md#quick-start-image).

Useful? A ⭐ helps other people find it. Something broken or confusing? [Tell me](https://github.com/SM4527/signalprism/issues/new/choose).

## What you get

- **Signals that mean something:** open-market purchases only. Option exercises, grants and tax withholdings are left out; automatic plan buys and same-day round trips are flagged and never alerted. [How scoring works →](docs/SIGNALS.md)
- **A score with its breakdown:** deterministic, so you can see why a buy ranks where it does.
- **Cluster buying:** two or more insiders buying within 30 days, at least one an officer.
- **Phone alerts:** by default a CEO or CFO buy of at least $100K or a 10% holdings increase, with quiet hours, a daily cap and an optional digest. Never alerts on old history.
- **Returns after filing:** 30- and 90-day price return against SPY for each signal, with a Score check. Shown, never scored. [Details →](docs/RETURNS.md)
- **Followed investors:** follow a short list of big investors through their public SEC filings (13D/13G, Form 4 and 13F), and see what they added, trimmed, bought new or exited each quarter. These are past positions, not recommendations. [Details →](docs/INVESTORS.md)
- **Valuation context:** P/E now and at the insider's price, distance from the 200-day average, and the 52-week range, from SEC XBRL data plus an optional free Tiingo key. Shown, never scored. [Valuation details →](docs/ENRICHMENT.md)
- **Light and dark mode:** switch between Light, Dark and System in the top bar.
- **Portfolio-aware with [FolioPrism](https://github.com/SM4527/folioprism):** builds the watch list from your holdings and marks signals in stocks you own, directly or through funds.

## Screenshots

All from the sample stack, with made-up data.

![Ticker page: valuation, scored insider buys and returns after filing](docs/screenshots/ticker.png)

- [Signals](docs/screenshots/signals.png) · [Signals with the Superinvestor badge](docs/screenshots/signals-superinvestor.png) · [Optional columns](docs/screenshots/signals-columns.png)
- [Valuation card](docs/screenshots/valuation-card.png) · [Big investors card](docs/screenshots/big-investors.png)
- [Returns columns](docs/screenshots/signals-returns.png) · [Score check](docs/screenshots/score-check.png)
- [Investors](docs/screenshots/investors.png) · [An Investor page](docs/screenshots/investor.png)
- [Watchlist](docs/screenshots/watchlist.png) · [Rules](docs/screenshots/rules.png) · [Status](docs/screenshots/status.png)

## Use it with live SEC data

Live data runs in a separate **personal stack** with its own database, on a port you pick with `PERSONAL_PORT` (8510 is a good choice). The sample stack is never touched.

This part builds from source, so it needs Git as well as Docker. On Windows, use Git Bash or WSL. The first start can take several minutes.

1. Get the code:

   ```bash
   git clone https://github.com/SM4527/signalprism.git
   cd signalprism
   ```

2. Create `.env.personal` in the repo root (never committed) with at least your SEC contact, which SEC requires on every request:

   ```ini
   PERSONAL_PORT=<port>
   SEC_USER_AGENT="Your Name your@email.example"
   PUSHOVER_APP_TOKEN=...   # optional: phone alerts
   PUSHOVER_USER_KEY=...
   ```

3. Start it and add the companies you follow:

   ```bash
   git config core.hooksPath scripts/hooks   # once: pre-push guard against committing private data
   ./scripts/personal-start.sh
   docker compose --env-file .env.personal -p signalprism-personal -f docker/compose.personal.yml exec app node scripts/watch-add.ts AAPL MSFT
   ```

Or point it at FolioPrism and the watch list builds itself from your holdings. All settings, the FolioPrism link and helper scripts: [docs/CONFIGURATION.md](docs/CONFIGURATION.md).

**Build the sample stack yourself:** from the same folder, `./scripts/start.sh` builds and starts it on http://127.0.0.1:8500, and `./scripts/stop.sh` stops it. Use this one to change the code. It shares port 8500 with the quick start above, so stop one before starting the other.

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
- [Returns after filing](docs/RETURNS.md): 30- and 90-day price return against SPY, the Score check
- [Followed investors](docs/INVESTORS.md): 13D/13G, Form 4, 13F, CUSIP review, exclusions, the Superinvestor badge
- [Privacy](docs/PRIVACY.md)
- [API endpoints](docs/API.md)
- [Architecture](docs/ARCHITECTURE.md) · [Development](docs/DEVELOPMENT.md) · [Changelog](CHANGELOG.md)

## Disclaimer

A personal research tool, not investment advice. Enrichment figures (P/E, price context) are context for reading a signal, not a recommendation.

## Built with Claude Code

Plan, code and tests were written in milestone sessions with [Claude Code](https://claude.com/claude-code), each milestone planned in plan mode and reviewed before commit. Testing against real SEC filings on the personal stack drove several fixes (ESPP and DRIP plan buys, holdings reported in other accounts, share-class tickers).

## Feedback

Tried the sample stack or live SEC data? [Open an issue](https://github.com/SM4527/signalprism/issues/new/choose) to report a bug, a filing that was parsed or scored wrong (a link to the SEC filing helps most), or a feature you'd like. Please leave out your Pushover keys, your SEC contact email and, if it's private, your watch list.

## License

MIT. See [LICENSE](LICENSE).
