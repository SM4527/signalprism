# Privacy

[← Back to README](../README.md)

- **Holdings stay in memory.** FolioPrism is only read (GET); only `in_direct`, `in_funds`, `in_portfolio` and `held_via` are stored. The API returns only the `held_via` flag, never dollar holdings.
- **Secrets stay out of the repository.** `.env.personal` and `data/local` are never committed; the Pushover keys, the price key and `SEC_USER_AGENT` are never logged or stored in the database.
- **Alerts leave the machine.** Pushover alerts reveal which stocks you follow to an outside service. Enable Pushover end-to-end encryption.
- **Price requests leave the machine.** Every price request tells Tiingo which ticker you are looking at, the same kind of exposure as Pushover (details under Enrichment).
- **The sample stack is offline.** It never calls SEC, Pushover or Tiingo; it logs would-be messages.
- **Source is SEC EDGAR only.** No third-party sites are scraped.
- **The API is local.** `/api/mcp/*` is GET only, bound to `127.0.0.1`, and answers loopback requests only.
