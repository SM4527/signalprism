# Configuration, personal stack and operations

[← Back to README](../README.md)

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
| Data | Fixtures, `DATA_MODE=mock` (seeded relative to startup); never calls SEC or Pushover | Live SEC data, `DATA_MODE=live` |
| Indicator | Yellow SAMPLE DATA banner | Blue "Personal" badge in the nav |
| URL | `http://127.0.0.1:8500` | `http://127.0.0.1:<PERSONAL_PORT>` |
| Compose file | `docker/compose.yaml` (project `signalprism-sample`) | `docker/compose.personal.yml` (project `signalprism-personal`) |
| Config | Built into the compose file | `.env.personal` (never committed) |
| Volume | `data/sample` | `data/local` |
| Scripts | `start.sh`, `restart.sh`, `logs.sh`, `stop.sh` | `personal-start.sh`, `personal-restart.sh`, `personal-logs.sh`, `personal-stop.sh` |

Both stacks reach FolioPrism over a shared Docker network. The start scripts create it if it is missing (`docker network create prism`).

```bash
./scripts/start.sh     # http://127.0.0.1:8500
./scripts/logs.sh
./scripts/stop.sh
```

### Quick start image

To try the sample data without cloning or building, use the published image (Intel/AMD and ARM). It needs only Docker with Compose.

```bash
curl -fsSL -o signalprism.yml https://raw.githubusercontent.com/SM4527/signalprism/main/docker/compose.quickstart.yml
docker compose -f signalprism.yml up -d --wait
```

Then open http://127.0.0.1:8500.

**Nothing is saved.** The sample database is rebuilt on every start, so watch-list and rule changes are lost when the container restarts.

- Stop: `docker compose -f signalprism.yml down`
- Update: `docker compose -f signalprism.yml pull`, then the `up` command again
- Remove, including any volumes (it defines none): `docker compose -f signalprism.yml down -v`

In Windows PowerShell, type `curl.exe` instead of `curl`. It has its own project, so it never touches the other stacks. It uses port 8500, the same as the sample stack, so only one of the two can run at a time.

## Configure

Settings are environment variables. [.env.example](../.env.example) lists all of them with placeholders and says which are required; for the personal stack copy it to `.env.personal` (never committed). The sample stack sets what it needs in `docker/compose.yaml`.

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

Live data for your real watch list, on its own port (set by `PERSONAL_PORT`; the README names the usual one) and its own database in `data/local`. It is started and stopped only by you; the sample stack is what to use for development and demos.

Create `.env.personal` in the repository root (it is never committed):

```ini
PERSONAL_PORT=<port>
SEC_USER_AGENT="<your name> <your email>"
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

## Watch list and FolioPrism

Add or remove tickers by hand with the scripts inside the running container (tickers come only from the command line). The first `scripts/watch-add.ts` run loads the ticker map: from SEC in live mode, from a fixture in mock mode.

```bash
docker compose -f docker/compose.yaml exec app node scripts/watch-add.ts ACMR FLCN        # sample stack
docker compose --env-file .env.personal -p signalprism-personal -f docker/compose.personal.yml exec app node scripts/watch-add.ts TICKER   # personal stack
```

Use `scripts/watch-remove.ts` the same way. Unknown tickers are reported, not added.

The scheduler polls every 30 minutes on weekdays 06:00-22:30 ET and every 3 hours otherwise, so new tickers wait for the next poll (Status shows "Next poll due"). It works from the wall clock: after sleep or downtime it runs one catch-up poll. To poll right away (live mode only; the running scheduler does the poll and the script prints its counts):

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
| `enrich-missing.ts` | Enrich live signals that have no enrichment row, or recompute the fundamentals of existing rows with `--refresh-fundamentals` (`npm run enrich:missing`); see [enrich-missing](ENRICHMENT.md#enrich-missing). |
| `rescore-remarks.ts` | One-off (0.6.2): re-read "See Remarks" officer titles from `<remarks>` and rescore (`npm run rescore:remarks -- --dry-run`, `--limit`, `--accession`). Re-fetches the filings from SEC, live mode only; never pushes; stops if anything but the role would move scores. |
| `backfill-13f.ts` | Fetch an older 13F quarter of each followed filer, silently (`npm run backfill:13f -- --period 2026-06-30 [--investor <slug>] [--dry-run] [--refetch]`). Never sends or queues a notification. |
| `f13-summary.ts` | Print the exact 13F quarter summary of one investor and period and whether it would be sent (`npm run f13:summary -- --investor <slug> --period <YYYY-MM-DD> [--dry-run]`). Reads only; it never sends. |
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
- **A signal has no valuation card, or a row is missing after an upgrade:** run `enrich-missing` (see [enrich-missing](ENRICHMENT.md#enrich-missing)). Plan buys never have one.
- **Inspecting what happened:** `./scripts/logs.sh` (sample) or `./scripts/personal-logs.sh` (personal) shows one line per scheduler event.
