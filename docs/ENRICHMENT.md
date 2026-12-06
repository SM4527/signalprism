# Valuation enrichment

[← Back to README](../README.md)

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

Settings are in [Configure](CONFIGURATION.md#configure). Every price request tells Tiingo which ticker you are looking at (see [Privacy](PRIVACY.md#privacy)); requests are per ticker only, with no account or portfolio data.

<details>
<summary>Screenshots</summary>

![Valuation card on the Ticker page](screenshots/valuation-card.png)

![Optional valuation columns](screenshots/signals-columns.png)

</details>

A signal that timed out is finished by a background fetch or by the next poll (for signals filed within 7 days). To fill in live signals that have no enrichment at all (for example ones ingested before you turned enrichment on, or ones that failed on a 404 under 0.3.0), run the helper described under [enrich-missing](#enrich-missing), starting with `--dry-run`.

## Upgrading to 0.3.1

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

## enrich-missing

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
