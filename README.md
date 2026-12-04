# SignalPrism

[![CI](https://github.com/SM4527/signalprism/actions/workflows/ci.yml/badge.svg)](https://github.com/SM4527/signalprism/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Release](https://img.shields.io/github/v/release/SM4527/signalprism)](https://github.com/SM4527/signalprism/releases)

Self-hosted SEC Form 4 tracker for a personal watch list. It polls SEC EDGAR for the companies you follow, keeps only open-market purchases (code P), scores them into signals, detects cluster buying and sends Pushover alerts. The default alert rule is a CEO or CFO buy of at least $100K or a 10% holdings increase.

## Disclaimer

SignalPrism is a personal research tool, not investment advice.

![Signals](docs/screenshots/signals.png)

## What it does

- Source is SEC EDGAR only (submissions JSON and Form 4 XML); no third-party sites are scraped.
- Only non-derivative open-market purchases count. Option exercises, grants, conversions and tax withholdings are stored for audit, never alerted.
- One signal per insider per filing, with a deterministic score and its breakdown shown. Clusters are 2+ insiders within 30 days, at least one an officer.
- Plan buys (10b5-1, ESPP, DRIP, 401(k)) are shown with a badge but never alerted or clustered.
- Optional enrichment adds P/E, 200-day average and 52-week context to each signal and alert (shown, never scored); see Enrichment.
- Optional [FolioPrism](https://github.com/SM4527/folioprism) bridge builds the watch list from your holdings and marks held stocks.

**Tech stack:** Next.js 16 (App Router) with React 19 and TypeScript, Tailwind CSS v4 and shadcn/ui, SQLite via better-sqlite3 (plain SQL migrations), fast-xml-parser and zod for Form 4 parsing, Vitest for unit tests and Playwright for e2e. Runs on Node 24 in a Docker container (`node:24-slim`, `docker/Dockerfile`), with an in-process scheduler.

## Architecture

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

## Screens

| | |
|---|---|
| ![Ticker](docs/screenshots/ticker.png) | ![Watchlist](docs/screenshots/watchlist.png) |
| ![Rules](docs/screenshots/rules.png) | ![Status](docs/screenshots/status.png) |

## Run and stop

| | Sample stack (default) | Personal stack (optional) |
|---|---|---|
| Data | Fixtures, `DATA_MODE=mock` (seeded relative to startup); never calls sec.gov or Pushover | Live SEC data, `DATA_MODE=live` |
| Indicator | Yellow SAMPLE DATA banner | Blue "Personal" badge in the nav |
| URL | `http://127.0.0.1:8500` | `http://127.0.0.1:<PERSONAL_PORT>` |
| Compose file | `docker/compose.yaml` (project `signalprism-sample`) | `docker/compose.personal.yml` (project `signalprism-personal`) |
| Config | Built into the compose file | `.env.personal` (never committed) |
| Volume | `data/sample` | `data/local` |
| Scripts | `start.sh`, `restart.sh`, `logs.sh`, `stop.sh` | `personal-start.sh`, `personal-restart.sh`, `personal-logs.sh`, `personal-stop.sh` |

Both stacks reach FolioPrism over a shared Docker network. Create it once before the first start: `docker network create prism`.

```bash
./scripts/start.sh     # http://127.0.0.1:8500
./scripts/logs.sh
./scripts/stop.sh
```

## Watch list

Add or remove tickers by hand with the scripts inside the running container (tickers come only from the command line). The first `scripts/watch-add.ts` run loads the ticker map: from SEC in live mode, from a fixture in mock mode.

```bash
docker compose -f docker/compose.yaml exec app node scripts/watch-add.ts ACMR FLCN        # sample stack
docker compose --env-file .env.personal -p signalprism-personal -f docker/compose.personal.yml exec app node scripts/watch-add.ts TICKER   # personal stack
```

Use `scripts/watch-remove.ts` the same way. Unknown tickers are reported, not added.

The scheduler polls every 30 minutes on weekdays 06:00-22:30 ET and every 3 hours otherwise, so new tickers wait for the next tick. To poll right away (live mode only; the running scheduler does the poll and the script prints its counts):

```bash
docker compose --env-file .env.personal -p signalprism-personal -f docker/compose.personal.yml exec app node scripts/poll-now.ts
```

The container logs one line per scheduler event (started, lock claimed or waiting, tick ran or skipped, next tick in ET).

## SEC fair access

Every request carries a declared `SEC_USER_AGENT` (live mode refuses to start without it), all requests share one limiter at 8 requests per second, 429/403/503 answers back off exponentially, and repeated 403s pause polling for an hour and show a banner.

## FolioPrism

Set `FOLIOPRISM_URL` and the watch list is rebuilt from FolioPrism at start, daily, and with the "Refresh from FolioPrism" button on Watchlist: direct stocks plus the top 25 stocks held through funds. ETFs and mutual funds are filtered out using FolioPrism's data, never by SEC company numbers. Manual tickers stay. Badges and the "Held now" filter show current holdings, so older signals show today's holdings. Holdings stay in memory; only `in_direct`, `in_funds`, `in_portfolio` and `held_via` are stored.

The host must be `127.0.0.1`, `localhost`, `[::1]`, `host.docker.internal` or listed in `PRISM_NET_HOSTS`, or the app refuses to start. FolioPrism stays bound to `127.0.0.1` on the host, so containers reach it over the shared `prism` network by container name on its internal port 3000. The sample stack uses `http://folioprism-app:3000` (set in `docker/compose.yaml`); the personal stack sets `FOLIOPRISM_URL` and `PRISM_NET_HOSTS` in `.env.personal`. This works the same on Docker Engine and Docker Desktop.

Watchlist add, remove and refresh are POST routes that answer loopback requests only (by `Host` and `Origin`).

## Alerts

A new CEO or CFO buy (default: at least $100K or a 10% holdings increase, not late, not a plan buy), or a cluster that gains an insider, is queued as a notification; the scheduler's lock holder sends it. Alerts never fire for history: a company's first poll and any filing more than 3 days old at ingest are recorded only. Quiet hours (ET) delay everything; the daily cap (default 10) sends the rest in one summary the next morning; an optional daily digest bundles the non-urgent ones. Everything is on the Rules page (edits are loopback-only POST forms), with "Send test push". Status shows Pushover usage from the API's limit headers.

Set `PUSHOVER_APP_TOKEN` and `PUSHOVER_USER_KEY` in `.env.personal` (never committed; they are only read by the client and never logged or stored). Without them, or on the sample stack, nothing is sent: the sample stack logs the would-be messages. `PUSH_PORTFOLIO_HINT` (`off`, `flag`, `detail`) seeds the Rules page setting; default `off`. Delivery is at-least-once: a crash during a request can repeat a push, never lose one.

Pushover note: alerts reveal which stocks you follow to an outside service. Enable Pushover end-to-end encryption.

Housekeeping runs weekly in the scheduler and deletes old poll runs, failed fetches, notifications, audit lines and the stored data of long-inactive companies, never signals (`RETENTION_*` variables change the periods).

## Enrichment

Each signal carries a small valuation snapshot, taken when the filing is ingested. It is context for reading a signal, not a recommendation.

![Valuation card on the Ticker page](docs/screenshots/valuation-card.png)

- **The card** (Ticker page, newest signal): last close and its date, the 200-day average and the distance from it, the 52-week range and where the close sits in it, TTM EPS with its basis (diluted or basic, "approx" when Q4 is derived from the annual figure), P/E now and P/E at the insider's price, book value per share and P/B, the date of the latest quarter, and the sources. Anything that cannot be computed shows a dash or n/m with the reason (for example negative EPS).
- **The push line:** one extra line in the alert, such as `P/E 14.2 (12.8 at buy) · 8% below 200-DMA · 52w 31%`. Only the parts that exist are shown, and no names, amounts or holdings are added to it.
- **Signals columns:** optional P/E and "vs 200-DMA" columns, hidden by default (the choice is remembered).

![Optional valuation columns](docs/screenshots/signals-columns.png)

- **Shown, never scored:** enrichment has no effect on the score, the alert rules, clusters or whether a push is sent. A failed or slow fetch never blocks an alert: a push waits at most `ENRICH_TIMEOUT_MS` for it, and the row is filled in afterwards.
- **7-day price window:** only signals filed within `ENRICH_PRICE_WINDOW_DAYS` (default 7) days of enrichment get the price half, so a first-run backfill does not spend your price quota on old history. Older signals still get the fundamentals.
- **Sources:** fundamentals (EPS, equity, shares) come from SEC XBRL company facts through the same rate-limited, declared-User-Agent SEC client; prices come from your own [Tiingo](https://www.tiingo.com/) key (`PRICE_PROVIDER=tiingo`). Without a key the price half is skipped and nothing else changes. The sample stack uses made-up mock facts and prices and never calls SEC or Tiingo.
- **Tiingo terms:** the free tier is for internal, personal use. Fetched prices stay in your own database and are never committed or redistributed. Check Tiingo's current terms and limits (about 50 requests an hour, 1,000 a day, 500 unique tickers a month) before relying on them; SignalPrism stops short of the hourly and daily limits on its own and shows its call counts on Status. The key goes only in `.env.personal`, travels only in the `Authorization` header and is never logged, stored or shown; Status says only whether one is set.
- **Privacy:** every price request tells Tiingo which ticker you are looking at, the same kind of exposure as Pushover. Requests are per ticker only, with no account or portfolio data.
- **Splits:** closes are stored raw with their split factors and adjusted locally; dividends are ignored.

| Variable | Default | Meaning |
|---|---|---|
| `ENRICH_ENABLED` | `true` | Turn enrichment off entirely with `false`. |
| `PRICE_PROVIDER` | `mock` in the sample stack, `none` in live mode | `tiingo`, `none` or (sample only) `mock`. |
| `PRICE_API_KEY` | unset | Your provider key. Without it the price half is skipped. |
| `ENRICH_TIMEOUT_MS` | `10000` | How long one signal waits for its fetches before being stored as waiting. |
| `ENRICH_POLL_BUDGET_MS` | `30000` | Cap on the total time one poll spends waiting for enrichment. |
| `ENRICH_PRICE_WINDOW_DAYS` | `7` | Signals filed longer ago than this get no price half. |

A signal that timed out is finished by a background fetch or by the next poll (for signals filed within 7 days). To fill in live signals that have no enrichment at all (for example ones ingested before you turned enrichment on), run the helper inside the container. Start with a dry run, which reads only the database and lists what it would do with the estimated SEC and price requests:

```bash
docker compose --env-file .env.personal -p signalprism-personal -f docker/compose.personal.yml exec app node scripts/enrich-missing.ts --dry-run
docker compose --env-file .env.personal -p signalprism-personal -f docker/compose.personal.yml exec app node scripts/enrich-missing.ts --limit 25
```

`--limit N` (default 25) takes the newest N. The helper applies the same price window, price-provider guards, 30-minute retry cool-down and SEC pause as the poller; a signal whose fetch just failed is left for the next run. It runs in its own process with its own SEC limiter at 2 requests per second, so it stays inside SEC's limit next to the scheduler. On a dev machine the same thing is `npm run enrich:missing -- --dry-run`.

## Prism MCP

`GET /api/mcp/signals`, `/clusters`, `/ticker/[symbol]` and `/status` serve read-only JSON, bound to `127.0.0.1` and answering loopback requests only. The only portfolio information returned is the `held_via` flag, never dollar holdings. The matching `signalprism_*` tools live in [prism-mcp](https://github.com/SM4527/prism-mcp); a local model (for example in LM Studio) can answer questions about signals with no data leaving the machine, and [PrismBrief](https://github.com/SM4527/prismbrief) uses it to generate scheduled weekly Markdown briefs.

## Personal stack (optional)

Live data for your real watch list, on its own port (8510, set by `PERSONAL_PORT`) and its own database in `data/local`. It is started and stopped only by you; the sample stack is what to use for development and demos.

Create `.env.personal` in the repository root (it is never committed):

```ini
PERSONAL_PORT=<port>
SEC_USER_AGENT="Your Name your@email.example"
PRISM_NET_HOSTS=folioprism-personal-app
FOLIOPRISM_URL=http://folioprism-personal-app:3000
PUSHOVER_APP_TOKEN=...
PUSHOVER_USER_KEY=...
```

`SEC_USER_AGENT` is required in live mode. `FOLIOPRISM_URL` is optional and points at your personal FolioPrism container (`folioprism-personal-app`, internal port 3000); its host must also be listed in `PRISM_NET_HOSTS`. Pushover keys are optional; without them nothing is sent.

```bash
./scripts/personal-start.sh   # http://127.0.0.1:<PERSONAL_PORT>
./scripts/personal-restart.sh   # rebuild and restart, data kept
./scripts/personal-logs.sh
./scripts/personal-stop.sh
```

## Limitations

- Form 4 only; no 13F, no market-wide discovery.
- A 13-month history window.
- Plan buys (10b5-1, ESPP, DRIP, 401(k)) are shown but never alerted.
- "Held now" reflects current holdings, so older signals show today's holdings.
- Foreign private issuers rarely file Form 4, so they rarely show up.
- Valuation context only: no price-performance tracking yet, and EPS is as filed (no adjustments).

## Troubleshooting

- **Live mode refuses to start:** `SEC_USER_AGENT` is missing. Set it in `.env.personal` and restart.
- **Polling paused for an hour with a banner:** SEC answered repeated `403`s. Check that `SEC_USER_AGENT` is a real declared contact; polling resumes by itself.
- **App refuses to start with a `FOLIOPRISM_URL` error:** the host is not allowed. Add the FolioPrism container name to `PRISM_NET_HOSTS`.
- **FolioPrism not reachable from the container:** check that both apps are on the network (`docker network inspect prism`) and that FolioPrism's compose files attach `app` to `prism`.
- **Inspecting what happened:** `./scripts/logs.sh` (sample) or `./scripts/personal-logs.sh` (personal) shows one line per scheduler event.

## Development

```bash
npm install
npm run lint
npm test
npm run e2e
npm run privacy
```

Dockerfile and compose files live in `docker/`.

`npm run privacy` scans for personal data and the personal ports. The pre-push hook in `scripts/hooks/pre-push` runs it on the commits being pushed and refuses a dirty tracked tree. Enable it once per clone:

```bash
git config core.hooksPath scripts/hooks
```

## Built with Claude Code

Plan, code and tests were written in milestone sessions with [Claude Code](https://claude.com/claude-code), each milestone planned in plan mode and reviewed before commit. Testing against real SEC filings on the personal stack drove several fixes (ESPP and DRIP plan buys, holdings reported in other accounts, share-class tickers).

## License

MIT. See [LICENSE](LICENSE).