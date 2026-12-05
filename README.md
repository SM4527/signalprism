# SignalPrism

[![CI](https://github.com/SM4527/signalprism/actions/workflows/ci.yml/badge.svg)](https://github.com/SM4527/signalprism/actions/workflows/ci.yml)
[![License](https://img.shields.io/github/license/SM4527/signalprism?color=yellow)](LICENSE)
[![Release](https://img.shields.io/github/v/release/SM4527/signalprism?color=orange)](https://github.com/SM4527/signalprism/releases)

A self-hosted SEC Form 4 tracker for a personal watch list. It polls SEC EDGAR for the companies you follow, keeps only open-market purchases (code P), scores them into signals, detects cluster buying and sends Pushover alerts. The default alert rule is a CEO or CFO buy of at least $100K or a 10% holdings increase.

- **Signals:** one signal per insider per filing, from open-market purchases only, with a deterministic score and its breakdown.
- **Clusters:** 2+ insiders buying within 30 days, at least one an officer.
- **Alerts:** Pushover, with quiet hours, a daily cap and an optional digest.
- **Valuation snapshot and MCP API:** optional P/E and price context on each signal, and read-only JSON for [prism-mcp](https://github.com/SM4527/prism-mcp).

<!-- Hero: swap this one line to docs/demo.gif once it exists (npm run demo). -->
![Signals list on the sample stack](docs/demo.gif)

*Made-up sample data on the sample stack, not real filings or holdings.*

## Disclaimer

A personal research tool, not investment advice. Enrichment figures (P/E, price context) are context for reading a signal, not a recommendation.

## How it works

SignalPrism polls SEC EDGAR for your watch list and stores what it finds in SQLite. The web UI, the alerts and a read-only local API all read from that one database.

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

### Related apps

SignalPrism works with three sibling apps.

| App | What it does with SignalPrism |
|---|---|
| [FolioPrism](https://github.com/SM4527/folioprism) | Supplies your holdings: the watch list is built from them, and signals show "held" badges. SignalPrism only reads them (GET) and keeps just the badge flags. FolioPrism 1.4.1+ allows SignalPrism's container hostname by default. |
| [prism-mcp](https://github.com/SM4527/prism-mcp) | Exposes SignalPrism's read-only API as `signalprism_*` tools to a local model. Needs prism-mcp 0.4.3+ for the enrichment fields of SignalPrism 0.3.0+. Requires prism-mcp 0.5.3+ for cluster tools with SignalPrism 0.3.3+; older prism-mcp fails with a format mismatch. |
| [PrismBrief](https://github.com/SM4527/prismbrief) | Uses prism-mcp to generate scheduled weekly Markdown briefs that include SignalPrism's signals. |

### Tech stack

Next.js 16 (App Router) with React 19 and TypeScript, Tailwind CSS v4 and shadcn/ui, SQLite via better-sqlite3 (plain SQL migrations), fast-xml-parser and zod for Form 4 parsing, Vitest for unit tests and Playwright for e2e. Runs on Node 24 in a Docker container (`node:24-slim`, `docker/Dockerfile`), with an in-process scheduler.

## Prerequisites

- **Docker with Compose** (required): both stacks run in containers.
- **`SEC_USER_AGENT`** (required for live mode only): your name and email, sent with every SEC request. The sample stack does not need it.
- **A Tiingo key** (optional): prices for the valuation snapshot. Without one the price half is skipped.
- **A Pushover app** (optional): alerts. Without one nothing is sent.
- **FolioPrism 1.4.0+** (optional): builds the watch list from your holdings and shows held badges.

Node 24 and npm are needed only for development.

## Run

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

## Configure

Settings are environment variables. [.env.example](.env.example) lists all of them with placeholders and says which are required; for the personal stack copy it to `.env.personal` (never committed). The sample stack sets what it needs in `docker/compose.yaml`.

| Variable | Default | Meaning |
|---|---|---|
| `DATA_MODE` | `mock` | `mock` (fixtures, never calls SEC or Pushover) or `live`. The personal compose file sets `live`. |
| `DB_PATH` | `data/signalprism.db` | SQLite file (the compose files set it to `/data/signalprism.db`). |
| `SEC_USER_AGENT` | unset | **Required when `DATA_MODE=live`** (the app refuses to start without it): your name and email. |
| `SEC_DATA_URL`, `SEC_ARCHIVES_URL` | SEC's own hosts | Override only in tests (they point at a fake server). |
| `FOLIOPRISM_URL` | unset | FolioPrism to build the watch list from. Its host must be `127.0.0.1`, `localhost`, `[::1]`, `host.docker.internal` or listed in `PRISM_NET_HOSTS`, or the app refuses to start. |
| `FUND_EXPOSURE_MIN_PCT` | `0.01` | Percent of the portfolio, through funds, at which a watch-list stock beyond FolioPrism's Top 50 is labelled "via funds" (needs FolioPrism 1.5.0+). |
| `PRISM_NET_HOSTS` | unset | Comma-separated extra hosts allowed for `FOLIOPRISM_URL` (a container name on the `prism` network). |
| `PUSHOVER_APP_TOKEN`, `PUSHOVER_USER_KEY` | unset | Both set enables alerts in live mode. Read only by the Pushover client; never logged or stored. |
| `PUSHOVER_URL` | Pushover's own | Override only in tests. |
| `PUSH_PORTFOLIO_HINT` | `off` | `off`, `flag` or `detail`: seeds the Rules page setting for portfolio info in a push. |
| `ALERT_MAX_AGE_DAYS` | `3` | A signal whose filing is older than this at ingest is historical and never alerted. |
| `ENRICH_ENABLED` | `true` | Turn enrichment off entirely with `false`. |
| `PRICE_PROVIDER` | `mock` in the sample stack, `none` in live mode | `tiingo`, `none` or (sample only) `mock`. |
| `PRICE_API_KEY` | unset | Your provider key. Without it the price half is skipped. |
| `ENRICH_TIMEOUT_MS` | `10000` | How long one signal waits for its fetches before being stored as waiting. |
| `ENRICH_POLL_BUDGET_MS` | `30000` | Cap on the total time one poll spends waiting for enrichment. |
| `ENRICH_PRICE_WINDOW_DAYS` | `7` | Signals filed longer ago than this get no price half (the sample compose file sets `400`). |
| `RETENTION_POLL_RUN_DAYS` | `90` | Age at which weekly housekeeping deletes poll runs and failed fetches. |
| `RETENTION_NOTIFICATION_DAYS` | `365` | Age at which it deletes notifications. |
| `RETENTION_AUDIT_DAYS` | `1095` | Age at which it deletes audit lines. |
| `RETENTION_INACTIVE_DAYS` | `90` | How long an inactive company keeps its stored data. |

`PERSONAL_PORT` is read by `docker/compose.personal.yml` (the host port), not by the app.

## Setup (personal stack)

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

## Privacy

- **Holdings stay in memory.** FolioPrism is only read (GET); only `in_direct`, `in_funds`, `in_portfolio` and `held_via` are stored. The API returns only the `held_via` flag, never dollar holdings.
- **Secrets stay out of the repository.** `.env.personal` and `data/local` are never committed; the Pushover keys, the price key and `SEC_USER_AGENT` are never logged or stored in the database.
- **Alerts leave the machine.** Pushover alerts reveal which stocks you follow to an outside service. Enable Pushover end-to-end encryption.
- **Price requests leave the machine.** Every price request tells Tiingo which ticker you are looking at, the same kind of exposure as Pushover (details under Enrichment).
- **The sample stack is offline.** It never calls SEC, Pushover or Tiingo; it logs would-be messages.
- **Source is SEC EDGAR only.** No third-party sites are scraped.
- **The API is local.** `/api/mcp/*` is GET only, bound to `127.0.0.1`, and answers loopback requests only.

## Signals and scoring

- **Signals:** one signal per insider per filing, from non-derivative open-market purchases only. Option exercises, grants, conversions and tax withholdings are stored for audit, never alerted. Plan buys (10b5-1, ESPP, DRIP, 401(k)) are shown with a badge but never alerted or clustered. Round trips are flagged the same way (see below).
- **Score:** deterministic, with its breakdown shown.
- **Clusters:** 2+ insiders within 30 days, at least one an officer.

Limitations:

- Form 4 only; no 13F, no market-wide discovery.
- A 13-month history window.
- Plan buys (10b5-1, ESPP, DRIP, 401(k)) are shown but never alerted.
- "Held now" reflects current holdings, so older signals show today's holdings.
- Foreign private issuers rarely file Form 4, so they rarely show up; when they do, P/E and P/B are not computed.
- Valuation context only: no price-performance tracking yet, and EPS is as filed (no adjustments).

<details>
<summary>More screenshots</summary>

![Ticker page](docs/screenshots/ticker.png)

![Watchlist](docs/screenshots/watchlist.png)

![Rules](docs/screenshots/rules.png)

![Status](docs/screenshots/status.png)

</details>

## Round trips

A purchase offset by a same-day sale in the same filing (market-making or a hedge, such as a 10% owner buying and selling about the same shares) is not a conviction buy. A signal is a round trip when the shares the insider sold on the buys' dates (Table I, code S, same security; a sale without a price still counts) are at least 90% of the shares bought (`ROUND_TRIP_MIN_RATIO` in `src/lib/signals/score-config.ts`), for any role. `sold_same_day_shares` is stored on every signal.

- Score -3 as its own line; never matches an alert rule (no push, held row or digest entry); never counts toward a cluster or as an earlier buy.
- The Signals page shows a muted "Round trip" badge and hides these rows behind the "Show round trips" toggle (`rt=1`); the Ticker page lists them with the shares sold.
- A 4/A recomputes the flag from its own lines.

## Valuation enrichment

Each signal carries a small valuation snapshot, taken when the filing is ingested. It is context for reading a signal, not a recommendation.

- **The card** (Ticker page, newest signal): last close and its date, the 200-day average and the distance from it, the 52-week range and where the close sits in it, TTM EPS with its basis (diluted or basic, "approx" when Q4 is derived from the annual figure), P/E now and P/E at the insider's price, book value per share and P/B, the date of the latest quarter, and the sources. Anything that cannot be computed shows a dash or n/m with the reason (for example negative EPS). P/E, P/B and the percentage values are stored with exactly 4 decimals.
- **The push line:** one extra line in the alert, such as `P/E 14.2 (12.8 at buy) · 8% below 200-DMA · 52w 31%`. Only the parts that exist are shown, and no names, amounts or holdings are added to it.
- **Signals columns:** optional "P/E (now)", "P/E (buy)" (the price the insider paid over trailing EPS) and "vs 200-DMA" columns, hidden by default (the choice is remembered).

- **Shown, never scored:** enrichment has no effect on the score, the alert rules, clusters or whether a push is sent. A failed or slow fetch never blocks an alert: a push waits at most `ENRICH_TIMEOUT_MS` for it, and the row is filled in afterwards.
- **7-day price window:** only signals filed within `ENRICH_PRICE_WINDOW_DAYS` (default 7) days of enrichment get the price half, so a first-run backfill does not spend your price quota on old history. Older signals still get the fundamentals.
- **Sources:** fundamentals (EPS, equity, shares) come from SEC XBRL company facts through the same rate-limited, declared-User-Agent SEC client; prices come from your own [Tiingo](https://www.tiingo.com/) key (`PRICE_PROVIDER=tiingo`). Without a key the price half is skipped and nothing else changes. The sample stack uses made-up mock facts and prices and never calls SEC or Tiingo.
- **Funds with no SEC data:** closed-end funds have no company facts at SEC (it answers 404). That is final, not a failure: the fundamentals half is not applicable, the card says "SEC has no financial data for this issuer (common for funds)", an otherwise-ok row stays `ok`, and the answer is remembered per company for 30 days, with no retries in between.
- **Foreign issuers:** a company that reports under IFRS or in a non-US currency has no us-gaap EPS or equity to compute from. P/E and P/B are not computed and the card says "Reports under IFRS in a non-US currency; P/E and P/B not computed". There is no currency conversion.
- **Plan buys are skipped:** 10b5-1, ESPP, DRIP and 401(k) signals get no enrichment at all (no row, no SEC or price request, no enrichment in the API). Their card slot says "Plan purchase: valuation not computed".
- **Which ticker is priced:** an issuer can have several tickers (an ADR and its OTC line). Prices are looked up under the exchange-listed one, using SEC's `company_tickers_exchange.json` (fetched with the ticker map once a week, with the same User-Agent and limiter); for a ticker that file does not list, a five-letter ticker ending in F or Y is treated as OTC. The card shows the ticker that was priced.
- **Tiingo terms:** the free tier is for internal, personal use. Fetched prices stay in your own database and are never committed or redistributed. Check Tiingo's current terms and limits (about 50 requests an hour, 1,000 a day, 500 unique tickers a month) before relying on them; SignalPrism stops short of the hourly and daily limits on its own and shows its call counts on Status. The key goes only in `.env.personal`, travels only in the `Authorization` header and is never logged, stored or shown; Status says only whether one is set.
- **Splits:** closes are stored raw with their split factors and adjusted locally; dividends are ignored.

Settings are in [Configure](#configure). Every price request tells Tiingo which ticker you are looking at (see [Privacy](#privacy)); requests are per ticker only, with no account or portfolio data.

<details>
<summary>Screenshots</summary>

![Valuation card on the Ticker page](docs/screenshots/valuation-card.png)

![Optional valuation columns](docs/screenshots/signals-columns.png)

</details>

A signal that timed out is finished by a background fetch or by the next poll (for signals filed within 7 days). To fill in live signals that have no enrichment at all (for example ones ingested before you turned enrichment on, or ones that failed on a 404 under 0.3.0), run the helper described under [enrich-missing](#enrich-missing), starting with `--dry-run`.

### Upgrading to 0.3.1

Migration 0014 removes the enrichment rows of signals that failed on a SEC 404 under 0.3.0 and those of plan buys, and migration 0015 rewrites the stored P/E, P/B, % vs 200-DMA and 52-week position values to 4 decimals on its own. After upgrading:

1. Refill the removed fund rows (this costs no SEC request for them; the 404 is remembered). Dry run first:

```bash
docker compose --env-file .env.personal -p signalprism-personal -f docker/compose.personal.yml exec app node scripts/enrich-missing.ts --dry-run
docker compose --env-file .env.personal -p signalprism-personal -f docker/compose.personal.yml exec app node scripts/enrich-missing.ts
```

2. Optionally apply the new fund and foreign-filer rules to rows enriched under 0.3.0 (for example a foreign issuer that still says "no earnings-per-share data"). This recomputes only the fundamentals half; price fields stay as stored. Dry run first, then one ticker or `all`:

```bash
docker compose --env-file .env.personal -p signalprism-personal -f docker/compose.personal.yml exec app node scripts/enrich-missing.ts --refresh-fundamentals all --dry-run
docker compose --env-file .env.personal -p signalprism-personal -f docker/compose.personal.yml exec app node scripts/enrich-missing.ts --refresh-fundamentals TICKER
```

### enrich-missing

Fills or refreshes enrichment rows. Inside the container (personal stack):

```bash
docker compose --env-file .env.personal -p signalprism-personal -f docker/compose.personal.yml exec app node scripts/enrich-missing.ts --dry-run
docker compose --env-file .env.personal -p signalprism-personal -f docker/compose.personal.yml exec app node scripts/enrich-missing.ts --limit 25
docker compose --env-file .env.personal -p signalprism-personal -f docker/compose.personal.yml exec app node scripts/enrich-missing.ts --refresh-fundamentals TICKER --dry-run
docker compose --env-file .env.personal -p signalprism-personal -f docker/compose.personal.yml exec app node scripts/enrich-missing.ts --refresh-fundamentals all
```

On a dev machine, or inside the container, the plain forms are `node scripts/enrich-missing.ts ...` and `npm run enrich:missing -- ...`.

| Flag | Meaning |
|---|---|
| `--dry-run` | Read only the database and list what a run would do, with the estimated SEC and price requests; no network, nothing written. |
| `--limit N` | Enrich the newest N live signals that have no enrichment row. N is a positive whole number; default `25`. |
| `--refresh-fundamentals <TICKER\|all>` | Recompute only the fundamentals half of existing non-plan rows under the current rules, from the cached facts. `companyfacts` is fetched again only for an issuer whose cache is due. Stored price fields, the price half and `as_of` are untouched, so no price request is made. `TICKER` matches the signal's ticker or the ticker it was priced under (case-insensitive). Not combinable with `--limit`. |

The helper applies the same price window, price-provider guards, 30-minute retry cool-down and SEC pause as the poller; a signal whose fetch just failed is left for the next run. Without `--refresh-fundamentals` the helper enriches signals that have no row; with it, it only rewrites existing rows. Plan purchases (10b5-1, ESPP, DRIP, 401(k)) are never enriched, never refreshed, and are reported on their own line ("N plan purchases skipped") instead of in the "missing in all" count. Both modes respect the SEC pause, use their own SEC limiter at 2 requests per second, and exit with 1 when SEC paused them or a run failed, 2 on a usage error. They stop with a message when `ENRICH_ENABLED` is `false`.

## Alert rules and Pushover

A new CEO or CFO buy (default: at least $100K or a 10% holdings increase, not late, not a plan buy), or a cluster that gains an insider, is queued as a notification; the scheduler's lock holder sends it. Alerts never fire for history: a company's first poll and any filing more than 3 days old at ingest are recorded only. Quiet hours (ET) delay everything; the daily cap (default 10) sends the rest in one summary the next morning; an optional daily digest bundles the non-urgent ones. Everything is on the Rules page (edits are loopback-only POST forms), with "Send test push". Status shows Pushover usage from the API's limit headers, with the next monthly reset date.

Set `PUSHOVER_APP_TOKEN` and `PUSHOVER_USER_KEY` in `.env.personal` (never committed). Without them, or on the sample stack, nothing is sent: the sample stack logs the would-be messages. `PUSH_PORTFOLIO_HINT` (`off`, `flag`, `detail`) seeds the Rules page setting; default `off`. Delivery is at-least-once: a crash during a request can repeat a push, never lose one.

## /api/mcp endpoints

`GET /api/mcp/signals`, `/clusters`, `/ticker/[symbol]` and `/status` serve read-only JSON, bound to `127.0.0.1` and answering loopback requests only. The only portfolio information returned is the `held_via` flag, never dollar holdings. `/signals` takes `days`, `minScore`, `role`, `heldOnly`, `watchedOnly`, `includePlan` and `includeRoundTrips`; plan buys are left out unless `includePlan` is set, and carry no enrichment; round trips are left out unless `includeRoundTrips` is set, and every signal carries `round_trip` and `sold_same_day_shares` (`/ticker/[symbol]` keeps round trips, flagged and counted in `round_trip_count`; clusters never contain them). `/clusters` takes `days`; each cluster member carries `shares` (a decimal string, summed like `signal.shares`) since 0.3.3, which needs prism-mcp 0.5.3+. The matching `signalprism_*` tools live in [prism-mcp](https://github.com/SM4527/prism-mcp); a local model (for example in LM Studio) can answer questions about signals with no data leaving the machine, and [PrismBrief](https://github.com/SM4527/prismbrief) uses it to generate scheduled weekly Markdown briefs.

`GET /api/health` reports that the app is up.

## SEC access and rate limits

Source is SEC EDGAR only (submissions JSON, Form 4 XML, company facts and the ticker files); no third-party sites are scraped. Prices, when enabled, come from your own Tiingo key.

Every request carries a declared `SEC_USER_AGENT` (live mode refuses to start without it), all requests share one limiter at 8 requests per second, 429/403/503 answers back off exponentially, and repeated 403s pause polling for an hour and show a banner.

## Watch list and FolioPrism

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

### FolioPrism

Set `FOLIOPRISM_URL` and the watch list is rebuilt from FolioPrism at start, daily, and with the "Refresh from FolioPrism" button on Watchlist: direct stocks plus the top 25 stocks held through funds. ETFs and mutual funds are filtered out using FolioPrism's data, never by SEC company numbers. Manual tickers stay. Badges and the "Held now" filter show current holdings, so older signals show today's holdings.

Stocks on the watch list that the Top 50 misses are labelled "via funds" from FolioPrism's `/api/exposure` (1.5.0+) when their look-through share is at least `FUND_EXPOSURE_MIN_PCT`. This sets labels only: it never adds companies or changes polling, and only a yes/no flag is stored. A ticker added by hand is labelled at the next refresh (at most a day). With an older or unreachable FolioPrism the labels stay as they were.

The host must be `127.0.0.1`, `localhost`, `[::1]`, `host.docker.internal` or listed in `PRISM_NET_HOSTS`, or the app refuses to start. FolioPrism stays bound to `127.0.0.1` on the host, so containers reach it over the shared `prism` network by container name on its internal port 3000. The sample stack uses `http://folioprism-app:3000` (set in `docker/compose.yaml`); the personal stack sets `FOLIOPRISM_URL` and `PRISM_NET_HOSTS` in `.env.personal`. This works the same on Docker Engine and Docker Desktop.

Watchlist add, remove and refresh are POST routes that answer loopback requests only (by `Host` and `Origin`).

## Scripts

Run inside the container with `docker compose ... exec app node scripts/<name>.ts` (see the sections above), or on a dev machine with `npm run`:

| Script | What it does |
|---|---|
| `scripts/start.sh`, `restart.sh`, `logs.sh`, `stop.sh` | Control the sample stack. |
| `scripts/personal-start.sh`, `personal-restart.sh`, `personal-logs.sh`, `personal-stop.sh` | Control the personal stack. |
| `watch-add.ts`, `watch-remove.ts` | Add or remove manual watch list tickers (`npm run watch:add`, `watch:remove`). |
| `poll-now.ts` | Ask the running scheduler to poll now (`npm run poll:now`). |
| `enrich-missing.ts` | Enrich live signals that have no enrichment row, or recompute the fundamentals of existing rows with `--refresh-fundamentals` (`npm run enrich:missing`); see [enrich-missing](#enrich-missing). |
| `scripts/capture-mcp-fixtures.sh` | Dev only: capture `/api/mcp/*` responses from the sample stack into `tests/fixtures/mcp/`. |
| `trim-companyfacts.ts` | Dev only: trim raw SEC company facts downloads into fixtures (`npm run trim:facts`). |
| `scripts/privacy-scan.sh` | Scan for personal ports and secret values (`npm run privacy-scan`, alias `npm run privacy`). |

## Housekeeping

Housekeeping runs weekly in the scheduler and deletes old poll runs, failed fetches, notifications, audit lines and the stored data of long-inactive companies, never signals. A company's row is kept (inactive) while any filing or signal still references it, so its tickers keep resolving on the Ticker page and in the API; it is deleted only when nothing references it. Earlier versions deleted such rows while keeping the signals; 0.3.1's migration 0016 restores them, inactive and from local data only (`RETENTION_*` variables change the periods).

## Troubleshooting

- **Live mode refuses to start:** `SEC_USER_AGENT` is missing. Set it in `.env.personal` and restart.
- **Polling paused for an hour with a banner:** SEC answered repeated `403`s. Check that `SEC_USER_AGENT` is a real declared contact; polling resumes by itself.
- **App refuses to start with a `FOLIOPRISM_URL` error:** the host is not allowed. Add the FolioPrism container name to `PRISM_NET_HOSTS`.
- **FolioPrism not reachable from the container:** check that both apps are on the network (`docker network inspect prism`) and that FolioPrism's compose files attach `app` to `prism`.
- **A signal has no valuation card, or a row is missing after an upgrade:** run `enrich-missing` (see [enrich-missing](#enrich-missing)). Plan buys never have one.
- **Inspecting what happened:** `./scripts/logs.sh` (sample) or `./scripts/personal-logs.sh` (personal) shows one line per scheduler event.

## Development

```bash
npm install
npm run lint
npm test
npm run e2e
npm run privacy-scan   # same scan as the pre-push hook and CI (npm run privacy is the same script)
```

Dockerfile and compose files live in `docker/`.

`npm run privacy-scan` scans for personal data and the personal ports. The pre-push hook in `scripts/hooks/pre-push` runs it on the commits being pushed and refuses a dirty tracked tree. Enable it once per clone:

```bash
git config core.hooksPath scripts/hooks
```

### Screenshots

`SHOTS=1 npm run shots` regenerates `docs/screenshots/` from the sample stack on `127.0.0.1:8500`. It needs the sample stack running and Playwright Chromium (`npx playwright install chromium`).

### Demo GIF

`npm run demo` records `docs/demo.gif` from the sample stack only (the signal list with round trips shown, the ACMR ticker page with its valuation card and cluster, then Watchlist, Rules and Status through the top nav, back to the list so it loops). It asserts the SAMPLE DATA banner first, prints the GIF size and four extracted frame paths, records at 10 fps (8 fps if the file is over 5 MB), and exits 1 if it is still over 5 MB. It needs the sample stack running, Playwright Chromium and `ffmpeg` on the PATH. After recording, point the hero line at `docs/demo.gif`.

## Built with Claude Code

Plan, code and tests were written in milestone sessions with [Claude Code](https://claude.com/claude-code), each milestone planned in plan mode and reviewed before commit. Testing against real SEC filings on the personal stack drove several fixes (ESPP and DRIP plan buys, holdings reported in other accounts, share-class tickers).

## License

MIT. See [LICENSE](LICENSE).
