# API endpoints

[← Back to README](../README.md)

`GET /api/mcp/signals`, `/clusters`, `/ticker/[symbol]` and `/status` serve read-only JSON, bound to `127.0.0.1` and answering loopback requests only. The only portfolio information returned is the `held_via` flag, never dollar holdings. `/signals` takes `days`, `minScore`, `role`, `heldOnly`, `watchedOnly`, `includePlan` and `includeRoundTrips`; plan buys are left out unless `includePlan` is set, and carry no enrichment; round trips are left out unless `includeRoundTrips` is set, and every signal carries `round_trip` and `sold_same_day_shares` (`/ticker/[symbol]` keeps round trips, flagged and counted in `round_trip_count`; clusters never contain them). `/clusters` takes `days`; each cluster member carries `shares` (a decimal string, summed like `signal.shares`) since 0.3.3, which needs prism-mcp 0.5.3+. The matching `signalprism_*` tools live in [prism-mcp](https://github.com/SM4527/prism-mcp); a local model (for example in LM Studio) can answer questions about signals with no data leaving the machine, and [PrismBrief](https://github.com/SM4527/prismbrief) uses it to generate scheduled weekly Markdown briefs.

`GET /api/health` reports that the app is up.
