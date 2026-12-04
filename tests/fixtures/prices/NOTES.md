# Price fixtures

All synthetic: a seeded random walk of split-adjusted closes on trading days (weekends and the static holiday list skipped), ending 2026-12-02. Nothing here is real market data. Each file carries its ticker in a `ticker` field; the mock provider keys on that, not the file name.

- `ACMR`, `BFLD`, `CDWD`, `DNMF`, `EVMD`, `FLCN`, `HLFN`, `IRBR`, `JNPR`, `HLFD` - the made-up sample watch list (300 bars each).
- `synthetic_short_history.json` (`SHRT`) - 150 bars: no 200-day average, no 52-week range.
- `synthetic_flat.json` (`FLAT`) - 260 bars all 50.00: high = low, so no 52-week position.
