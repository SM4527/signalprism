# CLAUDE.md — SignalPrism

Build **SignalPrism**, a self-hosted Form 4 tracker for a personal watch list: poll SEC EDGAR for the companies the user holds (from FolioPrism) and a short watchlist, keep only open-market purchases (code P), group them into scored signals, detect clusters, and send Pushover alerts. The default alert rule is CEO or CFO buys of ≥ $100K or a ≥ 10% holdings increase. It serves a read-only local API for Prism MCP. The full plan is in `.notes/PLAN.md`. It is a research tool, not investment advice; keep that line in the README and UI footer.

**v1 scope:** watch list only, polled per company. Market-wide polling, the superinvestor (13F) badge and price tracking are v2. Don't build them unless asked.

## Privacy (mandatory)

The user runs SignalPrism on a separate personal stack linked to their real FolioPrism portfolio. The watch list itself reveals what they hold.

- Develop, test and demo only on fixtures and the **sample** stack on `http://127.0.0.1:8500` (Compose project `signalprism-sample`, `DATA_MODE=mock`).
- Never read `data/local/`, `.env.personal`, the personal database or its watch list. Never start, stop, call or read logs from the personal stack (`:8510`, project `signalprism-personal`) unless the user explicitly asks in the current session, and then only a health check.
- Never call FolioPrism's personal stack (`:8430`). The sample stack pairs only with sample FolioPrism (`:8420`).
- Never put `8510` or `8430` in committed code, config, fixtures or tests; the README may mention each once, in prose.
- Never ask for, read or write `PUSHOVER_APP_TOKEN`, `PUSHOVER_USER_KEY` or `SEC_USER_AGENT` values. Tests use fake Pushover and fake SEC servers. The sample stack never calls `api.pushover.net` or `sec.gov`; it logs would-be messages.
- Fixtures are real public Form 4 filings and submissions JSON from large, well-known companies chosen for edge cases. The sample watch list is made up. Never pick fixtures or examples from the user's holdings, and never ask what they hold.
- Cases no real filing covers use hand-written `synthetic_*.xml` fixtures: real Form 4 structure, made-up issuers, people and CIKs, each with a one-line note in `tests/fixtures/form4/NOTES.md`.
- Screenshots come only from the sample stack.

## App rules

- **Source:** SEC EDGAR only (`data.sec.gov/submissions/`, Form 4 XML, `company_tickers.json`). Never scrape Dataroma, OpenInsider or any other site.
- **Money and shares:** never use JS `number` for shares, prices, values or percentages. Use `decimal.js`; store as TEXT. Value = Σ(shares × price) per line.
- **Signal:** one insider × one filing, summing that insider's non-derivative P lines. Alerts are per signal and per cluster growth, never per line.
- **Filtering:** only non-derivative (Table I) code P lines with a price create a signal or count toward `signal.shares` and `signal.value`. Never treat option exercises (M), grants/awards (A), conversions (C) or tax withholdings (F) as purchases. Non-discretionary plan purchases are plan buys: the 10b5-1 box ticked, or a line footnote naming an employee stock purchase plan / ESPP, dividend reinvestment / DRIP, 401(k) or "terms predetermined by the issuer" (case-insensitive). The signal has `plan_kind` = `10b5-1` | `espp` | `drip` | `401k` (the box has priority), is shown with a badge (hidden by default in Signals), never matches an alert rule, never counts in a cluster and gets no first-buy points. A signal is a plan buy only when all its qualifying P lines are plan lines; if any discretionary P line exists the signal is built from those alone and the plan lines stay in the audit trail. A 10b5-1 footnote mention only sets `plan_suspected`. All other lines are stored for audit, never alerted.
- **Holdings increase:** group Table I lines by (`security_title`, `ownership_form`, `nature_of_ownership`). In each bucket, `owned_before = min(owned_after) − that line's shares − same-day Table I M shares in that bucket`. M lines affect only this baseline, and only when paired with a same-day P line. Then add the shares owned in the filing's `nonDerivativeHolding` rows (stored as `table_no = 'I-holding'`) of the same security (title compared case- and space-insensitively) that are not one of the P buckets. The signal's `owned_before` is that total; `≤ 0` means "New position", never a division.
- **Late filings:** `lag_days` counts business days, excluding weekends and NYSE/SEC federal holidays from the static 2025–2030 list in `src/lib/sec/holidays.ts`; late means > 2.
- **Lookbacks:** "first buy in 12 months" is relative to `signal.txn_date`, never `now()`. The initial 12-month backfill is ingested in chronological ascending order.
- **Roles:** normalize free-text titles to `CEO / CFO / COO / PRESIDENT / OTHER_OFFICER / DIRECTOR / HOLDER_10PCT / OTHER` (OTHER = only the isOther flag; shown, never alerted, never counted in clusters), keep the raw title, and keep the normalizer's test table up to date.
- **Default rule:** CEO or CFO, value ≥ $100K or increase ≥ 10% (incl. New position), not late, not 10b5-1. Directors off by default (≥ $250K when on); 10% owners off. Clusters: 2+ distinct insiders within 30 days, at least one officer; count distinct insiders by `owner_cik` (fallback: normalized `owner_name`), never `reporting_owner.id`; joint filers count once.
- **Amendments (4/A)** supersede the earlier signal; no re-push unless value changes by more than 20%.
- **Parser:** read every field through zod; a surprise becomes `parse_error`, never a crash of the poll.
- **SEC access:** every request sends `SEC_USER_AGENT` (refuse to start in live mode without it); one shared limiter at 8 req/s; exponential backoff on 429/403/503; after repeated 403s pause an hour and show a banner. Fetch a Form 4 only for accession numbers not seen before.
- **FolioPrism:** GET only (`/api/holdings`, `/api/analysis`). `FOLIOPRISM_URL` host must be `127.0.0.1`, `localhost`, `[::1]`, `host.docker.internal` or listed in `PRISM_NET_HOSTS`, else refuse to start. Holdings stay in memory; store only `in_portfolio` and `held_via`.
- **Pushover:** title ≤ 250, message ≤ 1024, URL ≤ 512 characters. Portfolio info follows `PUSH_PORTFOLIO_HINT` (default `off`). Dedup per (rule, signal), per joint group, and for clusters per (rule, issuer, window, insider set); a cluster pushes only when it holds an insider not in any cluster notification for that issuer and rule in the last 60 days (shrunk or reshuffled sets never push). A 4/A of a pushed signal pushes again only when `repush` is true. Quiet hours (hold everything), digest, daily cap. No emergency priority. Never alert a historical signal: one ingested during a company's first poll, or whose filing is older than `ALERT_MAX_AGE_DAYS` (3) at ingest. Ingest only inserts `held` rows into `notification_log` (`status`, `payload_json`); only the process holding the scheduler lock sends: it claims a row (`sending`), sends, then marks it, and rows stuck in `sending` go back to `held` when the lock is taken. Delivery is at-least-once: a crash mid-request can duplicate a push, never lose one.
- **Logs and `notification_log`:** never tokens, keys or holdings; `payload_json` holds only the message title, body, URL and priority.
- **Watch list sources:** boolean columns `in_direct`, `in_funds`, `in_manual` on `company` (a company can be in several).
- **SQLite and scheduler:** set `PRAGMA journal_mode = WAL` and `PRAGMA busy_timeout = 5000` on DB init. Boot the scheduler once from `instrumentation.ts` only when `NEXT_RUNTIME === 'nodejs'`, guarded by the SQLite lock row.
- **API:** bind to `127.0.0.1`. `/api/mcp/*` is GET only and answers loopback requests only.
- **Score:** deterministic, weights in one config file, breakdown stored and shown. No AI model in scoring or filtering.

## Stack

Next.js 16 (App Router), TypeScript strict, Node 24, Tailwind v4, shadcn/ui, SQLite (better-sqlite3, plain SQL migrations), fast-xml-parser + zod, in-process scheduler with a lock row, Vitest, Playwright.

## Layout

- `src/lib/sec/` — EDGAR client, rate limiter, submissions reader, Form 4 parser, title normalizer, ticker map
- `src/lib/signals/` — signal builder, score, cluster detector, rule evaluator
- `src/lib/watchlist/` — watch list builder, FolioPrism client
- `src/lib/enrich/` — fundamentals (TTM EPS, BVPS), price provider adapter, `price_bar` cache, trend math (M9)
- `src/lib/returns/` — returns after filing: pure `computeReturns`, eligibility (v0.5.0)
- `src/lib/notify/` — Pushover client, formatter, quiet hours, digest
- `src/app/api/mcp/` — read-only JSON for Prism MCP
- `tests/fixtures/form4/` — `<accession>.xml` plus a one-line note of the case it covers
- `tests/fixtures/submissions/` — sample-company submissions JSON
- `tests/sec/` — one test per parser edge case in PLAN section 6
- `scripts/` — `start.sh`, `stop.sh`, `restart.sh`, `logs.sh`, `personal-start.sh`

## Working style

- One milestone at a time (PLAN section 14); start in plan mode; stop at the end of each milestone for review.
- Before calling a milestone done: `npm test`, `npm run lint`, migrations apply on a fresh database, sample stack starts on :8500.
- Ask before adding a dependency.
- Never run git push; the user pushes. Chain verification commands with && so nothing runs after a failure.
- Dense, scannable, dark-mode-first UI matching FolioPrism. Yellow SAMPLE DATA banner on the sample stack.
- If a task seems to need live SEC data or personal data, stop and ask the user.

## Held-via labels from FolioPrism exposure (v0.4.0)

Plan: `.notes/EXPOSURE_PLAN.md` section 4. Option A only: **no change to the watch list or EDGAR polling.**

- After the Top 50 map is built, call FolioPrism `GET /api/exposure` once per bridge refresh for watch-list and newly ingested tickers missing from the map and not held directly; chunks of 100; cached with the other bridge data (~1 hour). GET only, same `FOLIOPRISM_URL` host guard.
- Held via funds when `totalPct ≥ FUND_EXPOSURE_MIN_PCT` (default `0.01`, percent of portfolio).
- Store nothing new: only `in_portfolio` and the `held_via` enum, as today. Exposure numbers stay in memory and never reach logs, `notification_log` or pushes.
- Set labels where `held_via` is set today. Find that code first; don't add a new relabelling path. Score unchanged.
- FolioPrism 404 (older than 1.5.0) or unreachable: keep the Top 50 behaviour, log once per refresh.
- `/api/mcp/status` adds `folioprismExposure: "available" | "unavailable" | "not_configured"`. This is the only API shape change; prism-mcp must accept it first, prism-mcp v0.5.4 does that; don't tag until the user confirms it has shipped.
- Sample stack pairs only with sample FolioPrism (:8420); tests use a fake FolioPrism server.
- Release v0.4.0: CHANGELOG includes the round-trip "—" UI fix currently under `[Unreleased]`.

## Returns after filing (v0.5.0)

Plan: `.notes/RETURNS_PLAN.md`. Work one step at a time (4a–4d), plan mode first, stop for review after each.

**What it is:** for each eligible signal, the stock's 30- and 90-day price return after the filing, against SPY over the same dates, plus a Score check card. Shown, never scored, never in pushes.

**Rules:**
- **Base date** = first trading day after `filed_at`; for a 4/A chain, the earliest `filed_at` in the chain. Never the transaction date, never the filing-day close.
- **Horizon close** = last trading day on or before base date + N calendar days (`RETURN_HORIZONS=30,90`). Mature only when that date is ≤ the latest bar for both the ticker and `RETURN_BENCHMARK` (default `SPY`); otherwise `pending`.
- Benchmark uses **exactly the same base date and price date** as the stock. If the benchmark lacks a bar on that date, stay `pending`.
- Return = (close ÷ base close − 1) × 100; excess = return − benchmark return (pp). `decimal.js`, stored as TEXT, 4 decimals.
- Price return, split-adjusted, dividends excluded on both sides; label it "price return" in UI, API and README.
- Every calculation reads base and horizon closes from **one** `getBars` call. Never combine a stored close with freshly adjusted bars.
- Eligible: non-superseded signals with a priced ticker. Not eligible: superseded, round-trip pairs, plan/ESPP purchases. Unavailable reasons are fixed strings: `no_price_ticker`, `not_found`, `out_of_range`, `no_bars_after`.
- Reuse the M9 price stack only: `PriceProvider`, `price_bar`, `ensureBars`/`getBars`, `price_fetch` (one call per ticker per day), the 50/hour and 1,000/day guards, `price_cooldown`, `price_ticker_month`. No new provider, no new key, no bulk fetch.
- The daily fill job runs at 05:30 ET in the existing scheduler under the lock row. It must never run inside a poll, block ingest, delay enrichment or touch alerts.
- `scripts/fill-returns.ts` follows the `enrich-missing` pattern (`--dry-run`, `--limit`, `--max-new-tickers`, `--ticker`, `--recompute`), is idempotent and by default leaves 100 monthly unique Tiingo tickers unused.
- Score check: medians, share beating SPY, groups with n < 10 show "too few". Uses the score stored on the signal.
- `/api/mcp/signals` and `/api/mcp/ticker/[symbol]` add `returns` (or `null`) with the exact shape in plan section 8; `/api/mcp/status` adds `returns` counts. Keep a snapshot test of that shape. Any change to it needs a prism-mcp acceptance release first, so stop and tell the user before changing it.
- `error` columns hold short error classes only, never messages, bodies or keys.

**Sample stack and tests:**
- `tests/fixtures/prices/SPY.json` is synthetic, like the other sample series. The sample seed must show `ok`, `pending` and `unavailable` rows at both horizons.
- Sample stack: `PRICE_PROVIDER=mock`, never calls Tiingo or sec.gov. Tests use the M9 fake price server.
- Never run `fill-returns.ts` against the personal stack; the user does that (plan step 4f).

**Release v0.5.0:** README gets a short "Returns after filing" section with the price-return and small-sample notes and the disclaimer. Screenshots from the sample stack only.
