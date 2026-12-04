# Changelog

## [Unreleased]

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
