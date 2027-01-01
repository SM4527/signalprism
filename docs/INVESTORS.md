# Followed investors

[← Back to README](../README.md)

Follow a short list of big investors by filer CIK (add them on the **Investors** tab; the sample stack ships a made-up one, "Sample Activist LP"). Everything comes from **SEC EDGAR only** (each filer's submissions list and filings), on the same `SEC_USER_AGENT`, the shared 8 requests/second limiter and the same backoff; no other site is read.

- **Schedule 13D / 13G** (the XML forms, from December 2024): stakes with percent of class and the change from the previous filing. A new 13D pushes; a 13D/A pushes at a change of 1.0 percentage point or more (or a drop below 5%); a 13D/A that takes a stake from 5% or more to below 5% says so in the title and on the stake line ("exit, now below 5% (6.28% → 4.53%)", or "exit, now 0%": a 0% filing can also follow a merger or a change in the filing group, so it does not say sold), and with no previous % on file any stake below 5% reads as an exit; a 13G or 13G/A follows **`INVESTOR_13G_MODE`** (off, digest or push; default digest), set on Rules. Older `SC 13D`/`SC 13G` filings are listed as links only and never alert.
- **Form 4** by a followed investor as a 10% owner (open-market buys, code P, with a price) uses the same rules as every other Form 4, and pushes at **$1M or more** (`INVESTOR_F4_MIN_VALUE`). Sells are shown and never alerted. These issuers need not be on your watch list; Signals shows them under Source: Investors.
- **13F-HR** (latest period only, from 2022-12-31): holdings and percent of the reported portfolio on the Investor page, and the **Superinvestor** badge (+1 once) on a new insider signal when an enabled investor held the issuer in a 13F that ended within 135 days before the transaction, or had an open 13D/13G stake of 5% or more. 13F filings never alert.
- **13F lag and coverage:** a 13F is a **past position up to 45 days old** after the quarter ends, covers US-listed holdings an institution reports, and not shorts, cash or non-US holdings. A 13F-HR/A that adds holdings (NEW HOLDINGS) is stored, shown as a note and not merged. These are past positions, **not recommendations**.
- **CUSIP review:** 13F holdings carry CUSIPs, not tickers. SignalPrism resolves them from 13D/13G filings, then by an exact normalized name match (single match only, shown as unconfirmed). Ambiguous names stay unresolved, listed on the Investors tab, where you can pin a ticker or confirm a guess.
- **Exclusions:** per investor, by ticker or CUSIP (for example an activist's own controlled companies). Excluded filings are still stored and shown, marked "Excluded", but never alert (no push, no digest line) and never give the badge. An exclusion that cannot be resolved is listed, never dropped.
- **Backfill never pushes:** a new investor or filer is backfilled over 12 months, oldest first, silently; disabling and enabling an investor does not repeat it.
- **API:** `/api/mcp/investors`, `/investor/[slug]`, and `source`, `investor_id` and `superinvestor` on signals, `investors` on `/ticker/[symbol]` and `/status` ([details](API.md)). **Needs the prism-mcp release that accepts these fields.** Only booleans (`onWatchlist`, `heldVia`) describe your holdings, never amounts.

## Quarter-over-quarter changes (0.7.0)

Each 13F period of a followed investor is compared with the quarter before: **new, added, trimmed, exited or unchanged**, with shares before and after, the change in percent, the value and the position's share of the reported portfolio. The Investor page shows the table above the holdings, with filter chips and a picker for any stored quarter that has a diff; the Investors tab has a "Latest changes" column; a held ticker's Big investors card says what the investor did there ("added 1.2M sh (+15%), Q3 2026").

- **Summed across the investor's filers, amendments merged.** An investor's position is the sum of its filers' reports (a 13F-HR/A restatement replaces the original; one that adds holdings is merged); a combined report that already includes another of its filers is used alone.
- **A missing filer is flagged, never read as exits.** A quarter is complete only when every filer expected from the previous quarter has filed (a 13F-NT counts), 45 days after quarter end plus three business days of grace. Until then the quarter is "waiting"; after that the filer is flagged on the Investors tab with three buttons: **Retired for 13F from <quarter>**, **Ignore for this period**, and, when a notice names a manager you do not follow, **Add filer**, which only prefills the Edit form for you to review and save. Positions of a missing filer show as "not reported", and a quarter that depends on an incomplete one is marked "not final".
- **Splits and CUSIP changes.** Kinds come from share counts, never value. A split is recognised from the implied prices in the two filings and shown with its ratio ("split-adjusted 10-for-1"); a CUSIP change is paired by issuer or by exact name ("CUSIP changed"); a price move that looks like a split without matching shares gets a "price suggests a split; check" note. Values reported in thousands by mistake are flagged and compared on shares only. Put/call and principal-amount rows are listed under "Options and other rows (not counted)" and never enter a diff.
- **A quarter summary** (one message per investor and quarter, when its 13Fs are all in and the diff is final, from a filing at most 14 days old; plus a correction when an amendment or a resolution changes it) follows **`INVESTOR_13F_SUMMARY_MODE`** (off, digest or push; default **digest**), set on Rules. Nothing is sent when you upgrade, from a backfill, or on the sample stack; excluded issuers are shown but never in a summary. `npm run f13:summary -- --investor <slug> --period <YYYY-MM-DD>` prints the exact text a summary would have and why it would or would not be sent; it never sends.
- **A 13F is a past position up to 45 days old** (a quarter that ended a while ago), so a change is not news and not a recommendation.
- `npm run backfill:13f -- --period <YYYY-MM-DD> [--investor <slug>] [--dry-run] [--refetch]` fetches an older quarter of each followed filer, silently. The sample stack includes a second synthetic investor, "Sample Splits Fund", with three quarters that show every note.

[Investors](screenshots/investors.png)

[An Investor page](screenshots/investor.png)

[Quarter-over-quarter changes of an investor](screenshots/investor-changes.png)

[Filer flags with their resolution buttons](screenshots/investors-flags.png)

[Big investors card on the Ticker page](screenshots/big-investors.png)

[Signals with the Superinvestor badge](screenshots/signals-superinvestor.png)

*Research tool, not investment advice. Filings show who held or bought what, with a delay.*

## Changes in 0.6.2

- **Stake chains follow the reporting persons** of each 13D/13G (same investor, issuer and class, overlapping people), not the filer CIK. **Previous %** compares with the previous filing in the same chain; a stake is **open** when the latest filing of any chain on the issuer is 5% or more, and a later filing that shares a reporting person supersedes an earlier one. Exited stakes no longer show as open.

## Changes in 0.6.1

- **Latest 13F per investor:** the investor's latest period is the newest across all its filers; every filer's filing at that period counts and is summed; a filer whose newest filing is older is not latest.
- **Tickers not on your watch list:** a ticker held in a followed investor's latest 13F or stake still opens a Ticker page with the Big investors card (and `/api/mcp/ticker/[symbol]` answers with `tracked: false`). Anything else untracked is still a 404.
- **Pin and Override check the name:** a pin whose SEC name differs from the 13F name asks for "Save anyway" first; a ticker missing from SEC's current list is refused.
- **Dismiss:** an unresolved CUSIP can be dismissed (and restored under "Dismissed"); it returns when a newer 13F period holds it.
- **Previous %** compares with the same filer's previous filing for that issuer and class; `open` on a stake row is per issuer.

