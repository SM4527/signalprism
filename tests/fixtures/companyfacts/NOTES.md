# companyfacts fixtures

Trimmed to the tags in `src/lib/sec/companyfacts-schema.ts` by `npm run trim:facts` (raw downloads live in the gitignored `raw/`). Real files are large, well-known companies saved from SEC; synthetic files are made up (issuers, CIKs 91000xx).

- `ATT_CIK0000732717.json` - calendar year; no `StockholdersEquity` (NCI-inclusive tag less `MinorityInterest`); Q4 must be derived from the 10-K.
- `CAT_CIK0000018230.json` - calendar year; NCI-inclusive equity less `MinorityInterest`; Q4 derived; both a cover-page and a us-gaap share count.
- `GSBD_CIK0001572694.json` - a business development company: `StockholdersEquity` as filed and EPS tags that do produce four quarters (Q4 derived), so the `no_eps_facts` result is not triggered by this file (it stays covered by an inline test).
- `JNJ_CIK0000200406.json` - 52/53-week fiscal year (364-day years, 91-day quarters); has both equity tags; Q4 derived across years.
- `MSFT_CIK0000789019.json` - June fiscal year; `StockholdersEquity` as filed; a us-gaap share count next to the cover-page one.
- `PG_CIK0000080424.json` - June fiscal year; NCI-inclusive equity less `MinorityInterest`.
- `SPG_CIK0001063761.json` - Q4 reported directly in the 10-K (no derivation); multi-class issuer with no usable non-dimensional share total, so `no_shares_outstanding` (expected).
- `synthetic_missing_q4.json` - calendar year; Q4 only as FY − 9-month YTD; has equity and shares.
- `synthetic_negative_eps.json` - four quarters summing to −0.20 (P/E is n/m).
- `synthetic_negative_equity.json` - positive EPS, negative equity (P/B is n/m).
- `synthetic_basic_only.json` - only `EarningsPerShareBasic`.
- `synthetic_three_quarters.json` - three quarters only (`insufficient_quarters`).
- `synthetic_fiscal_year_june.json` - June year end, Q4 derived, latest quarter is Q1 of the next year; has equity and shares.
- `synthetic_fiscal_52_53.json` - quarters separated by gaps of 1, 2 and 2 days (J&J's real quarters have none).
- `synthetic_stale_shares.json` - cover-page share count more than 120 days from the equity date (`shares_outstanding_stale`).
- `synthetic_raw/foreign_ifrs.json` - a RAW (untrimmed) companyfacts document of a made-up foreign issuer (CIK 0009100101): `ifrs-full` EPS and equity in TWD, no us-gaap tags. Served by the fake SEC server so the real trim runs; the trim must flag it `foreign`.

## `sample/` (made-up companies of the sample stack)

`sample/<TICKER>.json` for the ten made-up sample companies (CIKs as in `tests/fixtures/sample/company_tickers.json`): four quarters of diluted EPS, equity and a cover-page share count, captured as of 2026-12-03. Even-numbered ones have no Q4 2025 quarter, only FY and 9-month YTD, so the TTM EPS derives Q4. Mock mode reads these (and the real files above) instead of calling SEC. EPS values are chosen so each ticker's P/E (now) lands between 9 and 28 against the anchored mock price (varied by ticker); each series is internally consistent (the four quarters sum to the TTM, FY minus 9-month YTD gives Q4). `tests/enrich/sample-pe.test.ts` guards 5 < P/E < 40; change a price fixture and it will tell you which EPS to move.
