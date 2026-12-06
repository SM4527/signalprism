# Price fixtures

All synthetic: a seeded random walk of split-adjusted closes on trading days (weekends and the static holiday list skipped), ending 2026-12-02. Nothing here is real market data. Each file carries its ticker in a `ticker` field; the mock provider keys on that, not the file name.

- `ACMR`, `BFLD`, `CDWD`, `DNMF`, `EVMD`, `FLCN`, `HLFN`, `IRBR`, `JNPR`, `HLFD` - the made-up sample watch list (300 bars each).
- `SPY.json` - the synthetic benchmark for returns after filing: a random walk from about 450 on the same 300 trading days as the others (it is not a watch-list company and not real SPY data). The mock provider shifts it with the other series.
- `synthetic_short_history.json` (`SHRT`) - 150 bars: no 200-day average, no 52-week range.
- `synthetic_flat.json` (`FLAT`) - 260 bars all 50.00: high = low, so no 52-week position.

On the sample stack the mock provider scales each series (by the median of buy price / close on the buy date) so the seeded purchases of that ticker sit inside its 52-week range, near their day's close (`sampleBuyAnchors` in `seed-sample.ts`). The files here are unscaled; tests that read them directly see the raw values. ACMR's 2026-11-16 buy at 20.00 is a synthetic fixture at twice its other buys and stays outside the range.
