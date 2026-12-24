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
- **Filtering:** only non-derivative (Table I) code P lines with a price create a signal or count toward `signal.shares` and `signal.value`. Never treat option exercises (M), grants/awards (A), conversions (C) or tax withholdings (F) as purchases. Non-discretionary plan purchases are plan buys: the 10b5-1 box ticked, or a line footnote naming an employee stock purchase plan / ESPP, dividend reinvestment / DRIP, 401(k) or "terms predetermined by the issuer" (case-insensitive). The signal has `plan_kind` = `10b5-1` | `espp` | `drip` | `401k` (the box has priority), is shown with a badge (hidden by default in Signals), never matches an alert rule, never counts in a cluster and gets no first-buy points. A signal is a plan buy only when all its qualifying P lines are plan lines; if any discretionary P line exists the signal is built from those alone and the plan lines stay in the audit trail. A 10b5-1 footnote mention only sets `plan_suspected`. All other lines are stored for audit, never alerted. **One exception (0.6.1):** a Table II line of an equity class convertible into another class (Berkshire Class A) counts as a purchase only when it is code P, acquired (A), has shares and a price above zero, has no conversion/exercise price, exercise date or expiration date, its title is an equity class (not an option, warrant, note, unit, right or preferred), and a footnote says it is convertible into shares. It is stored with `convertible_buy = 1`, and the signal's `security_class` names the class. Table II sales (S) are still ignored.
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
- Dense, scannable, light by default with an optional dark mode, matching FolioPrism; use color tokens, not hard-coded colors. Yellow SAMPLE DATA banner on the sample stack.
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

## Followed investors (M10)

Plan: `.notes/INVESTORS_PLAN.md` (revision 3). Work one step at a time (10a–10e), plan mode first, stop for review after each. Branch `m10-investors`.

**What it is:** follow a short list of big investors by filer CIK (Pershing Square, Carl Icahn, TCI Fund Management, Abrams Capital): Schedule 13D/13G stakes, their Form 4 trades as 10% owners, and their latest 13F holdings. Alerts for 13D stakes and Form 4 buys, 13Gs per a global setting, and a +1 superinvestor badge on insider signals.

**Not in M10 (plan section 15; don't build unless asked):** per-investor alert settings, PrismBrief changes.

**Source:** SEC EDGAR only (`submissions` JSON per filer CIK, filing index, 13D/13G XML, 13F primary doc and information table, `company_tickers.json`). Never OpenFIGI, Dataroma, WhaleWisdom or any other site. Same `SEC_USER_AGENT`, shared 8 req/s limiter, backoff and 403 pause.

**Rules:**
- Filer polling runs in the same poll tick, after company polling, under the lock row. `filer_cursor` per filer CIK; an idle cycle is one request per filer.
- Dedup by accession number across issuer and filer paths; store a filing once.
- A filing belongs to an investor when its filer CIK or any reporting-person CIK is in `investor_filer`. Joint groups count once.
- Backfill (12 months of 13D/13G and Form 4, the latest 13F and any RESTATEMENT of it) is ingested oldest first and **never pushes**.
- 13D/13G: parse only the XML form types (`SCHEDULE 13D`, `SCHEDULE 13D/A`, `SCHEDULE 13G`, `SCHEDULE 13G/A`). Take element names from the SEC spec/XSD in `.notes/` and the fixtures; if the spec is missing, stop and ask. Legacy `SC 13D`/`SC 13G`: metadata and link only, `is_legacy = 1`, never alerted.
- Stake % = highest percent of class among the investor's reporting persons on that filing. Stake change compares with the previous structured filing for the same investor and issuer.
- 13F: periods ending 2022-12-31 or later only; `value` in whole dollars (verify against the fixture). Holdings = `SH` rows without `putCall`, aggregated per CUSIP; put/call and PRN rows skipped. The latest of the original and any RESTATEMENT counts for a period; NEW HOLDINGS is stored with `applied = 0`, never merged. The current period (see 13F changes) drives the badge and the Investor page.
- CUSIP resolution order: 13D/13G filings → manual → exact normalized-name match (single match only, unconfirmed). Never guess when ambiguous; leave it unresolved.
- **No per-investor alert settings:** investors have only `enabled`. Global settings: `INVESTOR_13G_MODE` (`off`/`digest`/`push`, default `digest`), `INVESTOR_F4_MIN_VALUE` (default $1M), the 13D/A threshold (1.0 pp, or dropping below 5%).
- **Excluded issuers (`investor_excluded_issuer`):** seeded by ticker or CUSIP and resolved to issuer CIK; an entry that doesn't resolve goes to `investor_exclusion_unresolved` and is shown, never silently dropped. Excluded filings are still ingested and shown, but never trigger Form 4 or 13D/13G alerts (no push, no digest row) and never give the badge. One helper, `isExcluded(investorId, issuerCik)`. An exclusion applies only to that investor.
- Form 4s from followed investors use the existing parser and rules for P lines (Table I, code P, price, 10b5-1 unchecked, round-trip filtering). Issuers not on the watch list get `active = 0`, `in_followed = 1`; signals carry `source = 'investor'`. Clusters stay watch-list only. Sells are shown, never alerted.
- Superinvestor badge: +1 once, for new signals only, when an enabled investor (issuer not excluded for it) held the issuer in a 13F whose period ended within 135 days before `signal.txn_date`, or had an open 13D/13G stake (≥ 5%) on that date. Weight in the score config file. Never rescore stored signals. Add a superinvestor group to the Score check card.
- Alerts use the existing rule/notification machinery: quiet hours, held queue, digest, shared daily cap, dedup, `PUSH_PORTFOLIO_HINT`, Pushover limits (title ≤ 250, body ≤ 1024, URL ≤ 512). 13F filings never alert.
- All shares, values and percentages via `decimal.js`, stored as TEXT. Percentages as percentage strings.
- Zod on every field; a surprise is `parse_error` on that filing and the poll continues.

**Fixtures:** only four real ones (one filer submissions JSON, one `SCHEDULE 13D`, one `SCHEDULE 13G`, one 13F-HR with primary doc and information table) plus the spec, all saved by the user. Every other case in plan section 12 is a `synthetic_*` fixture you write, with made-up issuers, people and CIKs matching the `sample-activist` investor in `config/investors.sample.json`, each noted in the folder's `NOTES.md`.

**Privacy:**
- The investor list is public, but overlap with the user's holdings is personal: only boolean `onWatchlist`/`heldVia` in API and UI, never dollar holdings.
- `config/investors.sample.json` is for the sample stack only; the personal stack's investors are configured on the Investors screen and live in the personal DB. Never read the personal stack's investor list.
- Never choose fixtures or examples from the user's holdings, never ask what they hold.
- Sample stack: seeded from `config/investors.sample.json` and fixtures; never calls sec.gov or Pushover.

**API:** new fields and endpoints exactly as in plan section 11, with snapshot tests. Any shape change needs a prism-mcp acceptance release first, so stop and tell the user before changing it.

**Release:** README gets a short "Followed investors" section (sources, 13F lag and US-only coverage, CUSIP review, exclusions, disclaimer). Screenshots from the sample stack only.

## 13F quarter-over-quarter changes (B)

Plan: `.notes/13F_CHANGES_PLAN.md`. One session per step (B2–B5), plan mode first, stop for review after each. Branch `b-13f-changes`. Step 0 results (which investors have two filers per period, what was pruned) are in `.notes/13f-step0.md`; read them before B2.

**What it is:** per followed investor and 13F period, positions summed across its filers with amendments merged; a diff against the previous period (new / added / trimmed / exited / unchanged); expected-filer tracking so a filer switch never reads as exits; one summary per investor per quarter plus corrections.

**Not in B (don't build unless asked):** per-investor alert settings, PrismBrief changes, score weight changes, options/PRN analysis, any non-SEC data source (no split or CUSIP data from anywhere else).

**Rules:**
- Keep every 13F period ending 2022-12-31 or later; never prune holdings. Store every information-table row with `put_call` and `ssh_prn_type`; "holdings" means `SH` rows without `put_call`, read through one helper.
- Filer report for a period = latest RESTATEMENT else the original, plus every NEW HOLDINGS filed after that base. Investor position = sum per CUSIP across filer reports; a combined report that includes another of the investor's filers is used alone (check "other included managers").
- Period status: `complete` / `waiting` / `filer_missing` / `no_previous` (plan 4.3). The **current period** for holdings, Ticker card, badge and API is the newest `complete` or `no_previous` one, through one helper.
- Expected filers = filers that filed a holdings report or 13F-NT for the previous period, minus retired/ignored. Deadline = quarter end + 45 days, rolled past weekends and U.S. federal holidays (static table, tested); grace 3 business days. 13F-NT counts as filed.
- Never call a position "exited" when its filer is missing: kind `not_reported`. Never call a first period "all new": `no_previous`.
- Kinds come from **shares**, never value. Splits are detected from the filings' implied prices (plan 6.3) and shown with the ratio; an unconfirmed case says "possible split; check". CUSIP changes are paired (plan 6.4). Put/call and PRN rows never enter the diff.
- Any amendment or resolution recomputes positions for its period and diffs for that period and the next. Recompute is idempotent.
- Summaries and corrections use the existing notification machinery (quiet hours, held queue, digest, shared cap, dedup, `PUSH_PORTFOLIO_HINT`, Pushover limits). `INVESTOR_13F_SUMMARY_MODE` (`off`/`digest`/`push`, default per plan 14). Sent only when a period becomes complete through live polling of a filing filed in the last 14 days; **never** from migrations, `backfill:13f`, investor backfill or the recompute of old periods. Excluded issuers are diffed and shown, never in summaries.
- `backfill:13f` and `f13:summary` support `--dry-run`; `f13:summary` never sends.
- Element names for amendments and 13F-NT come from the SEC Form 13F XML spec in `.notes/` and the saved fixtures. If the spec is missing, stop and ask.
- All shares, values and percentages via `decimal.js`, stored as TEXT. Zod on every field; a surprise is `parse_error` on that filing and the poll continues.
- Default views don't change: Signals page, home page and existing API fields keep their values for existing sample data.

**Fixtures:** two real ones saved by the user (one 13F-HR/A NEW HOLDINGS, one 13F-NT, from managers the user doesn't follow) plus the spec. Every other case in plan section 12 is a `synthetic_*` fixture you write for the `sample-activist` investor or a synthetic two-filer investor, noted in `NOTES.md`. Never real names of the user's followed investors or holdings in fixtures.

**Privacy:** same as M10. Investor positions are public filing data; overlap with the user's holdings is boolean only. Never read or query the personal stack or `data/local/`; the user runs Step 0 and the rollout.

**API:** fields exactly as plan section 11.1, and the two changes endpoints in 11.2 (`/api/mcp/investor/[slug]/changes`, `/api/mcp/changes`; read by prism-mcp 0.11.0's new `signalprism_investor_changes` tool), with snapshot tests. They must match what prism-mcp 0.10.2 accepts; any shape change after that release needs another acceptance release, so stop and tell the user first.

**Release:** version 0.7.0. README "Followed investors" gains a short "Quarter-over-quarter changes" paragraph (summed across filers, amendments merged, missing-filer flags, split and CUSIP handling, 45-day lag, not recommendations) and the two scripts in the scripts section. Screenshots from the sample stack only.


## Tooling

Run tools from `node_modules`, never via `npx`: `npm test`, `npm run lint`, `node_modules/.bin/tsc --noEmit`, `node_modules/.bin/vitest`. Don't add dependencies or fetch from npm without asking first.
