# Architecture

[← Back to README](../README.md)

## Overview

A self-hosted SEC Form 4 tracker for a personal watch list. It polls SEC EDGAR for the companies you follow, keeps only open-market purchases (code P), scores them into signals, detects cluster buying and sends Pushover alerts. The default alert rule is a CEO or CFO buy of at least $100K or a 10% holdings increase.

- **Signals:** one signal per insider per filing, from open-market purchases only, with a deterministic score and its breakdown.
- **Clusters:** 2+ insiders buying within 30 days, at least one an officer.
- **Alerts:** Pushover, with quiet hours, a daily cap and an optional digest.
- **Valuation snapshot and MCP API:** optional P/E and price context on each signal, and read-only JSON for [prism-mcp](https://github.com/SM4527/prism-mcp).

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

Returns after filing run apart from polling: a daily fill job at 05:30 ET in the same scheduler (lock-holding process only, never inside a poll or an alert) reads closes through the price provider and cache and writes the 30- and 90-day price returns to `signal_return`; shown in the UI and API, never scored.

### Related apps

SignalPrism works with three sibling apps.

| App | What it does with SignalPrism |
|---|---|
| [FolioPrism](https://github.com/SM4527/folioprism) | Supplies your holdings: the watch list is built from them, and signals show "held" badges. SignalPrism only reads them (GET) and keeps just the badge flags. FolioPrism 1.4.1+ allows SignalPrism's container hostname by default. |
| [prism-mcp](https://github.com/SM4527/prism-mcp) | Exposes SignalPrism's read-only API as `signalprism_*` tools to a local model. Needs prism-mcp 0.4.3+ for the enrichment fields of SignalPrism 0.3.0+. Requires prism-mcp 0.5.3+ for cluster tools with SignalPrism 0.3.3+; older prism-mcp fails with a format mismatch. Requires prism-mcp 0.7.4+ for returns after filing with SignalPrism 0.5.0+ (a pending horizon has null `baseDate` and `targetDate`). |
| [PrismBrief](https://github.com/SM4527/prismbrief) | Uses prism-mcp to generate scheduled weekly Markdown briefs that include SignalPrism's signals. |

### Tech stack

Next.js 16 (App Router) with React 19 and TypeScript, Tailwind CSS v4 and shadcn/ui, SQLite via better-sqlite3 (plain SQL migrations), fast-xml-parser and zod for Form 4 parsing, Vitest for unit tests and Playwright for e2e. Runs on Node 24 in a Docker container (`node:24-slim`, `docker/Dockerfile`), with an in-process scheduler.
