Full 13F as filed; not selected from the user's holdings.

Real, saved by the user (public filings; not chosen from anyone's holdings):

- `0001172661-26-002336/` - original `13F-HR`, period 03-31-2026, 11 rows, all `SH`, no `putCall`; `value` in whole dollars; `tableValueTotal` equals the sum of the rows.
- `0001172661-25-001497/` - `13F-HR/A`, amendment type `NEW HOLDINGS` (period 12-31-2024): one row, `isAmendment`, `amendmentNo`, `amendmentInfo/amendmentType` as parsed.
- `0001595082-26-000027/` - real `13F-HR/A` NEW HOLDINGS (Davidson Kempner, period 2025-09-30, filed 2026-02-17, amendment 1, `confDeniedExpired` true; confidential-treatment positions from the 2025-11-14 original). Kellanova has SH, Put and Call rows on one CUSIP (only SH counts as a holding); Steelcase CL A. Empty FIGI column.
- `0001415889-25-021636/` - real `13F-NT` (Invik S.A., CIK 0001897270, period 2025-06-30, filed 2025-08-13), primary doc only. Report type 13F NOTICE; one other manager reporting for it: Kinnevik AB (publ), 028-22117, CIK 0001766574.

Synthetic (`synthetic_*/`, sample-activist as filer, made-up issuers and CUSIPs; each has `primary_doc.xml` and `infotable.xml`):

- `synthetic_hr_mixed` - 13F-HR with the mixed cases: two SH rows for one CUSIP (aggregation), a put row and a PRN row (skipped), a CUSIP shared with a sample 13D issuer (13dg path), the excluded issuer SMPLX, an unresolvable name, and a name that matches two issuers.
- `synthetic_hra_restatement` - 13F-HR/A RESTATEMENT of the same period: replaces the holdings (BFLD restated to 150,000 shares; the put and PRN rows are gone).
- `synthetic_hra_new_holdings` - 13F-HR/A NEW HOLDINGS: stored with `applied = 0`, never merged.
- `synthetic_hr_older_period` - 13F-HR for the previous quarter (06-30-2026): never fetched once a newer period is known.
- `synthetic_hr_pre2023` - period 09-30-2022 (values were in thousands): rejected.
- `synthetic_hra_bad_type` - 13F-HR/A with an unknown amendment type: `parse_error`.
- `synthetic_hr_bad_value` - a `value` that is not whole dollars: `parse_error`.
- `synthetic_hr_bad_cusip` - a 5-character CUSIP: `parse_error`.
- `synthetic_malformed_primary` - truncated primary document: `parse_error`.
- `synthetic_malformed_infotable` - truncated information table: `parse_error`.
- `synthetic_hr_untracked` - one holding (Fernwood Dynamics) of an issuer that is in the ticker map but not on any watch list: the Ticker page and `/api/mcp/ticker` answer `tracked: false` with the Big investors card.

B3 diff-engine fixtures (`synthetic_chg_*`, sample-activist as filer, made-up issuers and CUSIPs; prev = period 06-30-2026, now = 09-30-2026):

- `synthetic_chg_prev` / `synthetic_chg_now` - two adjacent quarters covering every kind: KINDLE unchanged (+0.2%), BETA added (+50%), GAMMA trimmed (-40%), DELTA exited, EPSILON new, ZETA a 10-for-1 split (shares 10,000 to 100,000, price 200 to 21, so unchanged), ETA a 1-for-20 reverse split with a new CUSIP (same name, paired by name), THETA a CUSIP change with a new name (paired only once both CUSIPs map to one issuer CIK), IOTA two share classes (CL A and CL C CUSIPs, both kept as separate rows).
- `synthetic_chg_units_prev` / `synthetic_chg_units_now` - three positions whose `value` in the later quarter is in thousands by mistake (about 1/1000 of the right figure): the value-units flag, no split detection.

B4 fixtures (`synthetic_*`, made-up managers and CIKs; period 09-30-2026, filer sample-activist):

- `synthetic_nt_followed` - 13F-NT whose other manager is `0009999002` (the second filer in the tests): the notice counts as filed and the named manager is followed, so no flag.
- `synthetic_nt_empty_summary` - 13F-NT like `synthetic_nt_followed` (made-up filer 0009999001, other manager Sample Activist Advisers LLC, CIK 0009999002) whose `summaryPage` is present but empty (`<otherIncludedManagersCount/><tableEntryTotal/><tableValueTotal/>`), as on a real notice that failed with "summary" in 0.7.0: read as a NOTICE with no totals.
- `synthetic_nt_unfollowed` - 13F-NT naming a manager (`0009999777`, 028-77777) that is not one of the investor's filers: `reported_by_unfollowed` flag.
- `synthetic_nt_filenumber` - 13F-NT naming a manager by 13F file number only (no CIK, 028-99002): matched against the file number the second filer states on its own filings.
- `synthetic_hr_combination` - 13F COMBINATION REPORT (same table as `synthetic_hr_mixed`): lists `0009999002` in `summaryPage/otherManagers2Info` (included in this table) and an unrelated manager on the cover.

B5b sample-splits fixtures (`synthetic_splits_q1|q2|q3`, filer 0009999021 of the synthetic `sample-splits` investor; made-up issuers and CUSIPs except the excluded issuer, which uses a sample ticker-map name; three adjacent quarters, seeded by `seedSampleSplitsFilings`):

- `synthetic_splits_q1` - the base quarter, seven positions in whole dollars.
- `synthetic_splits_q2` - Q2 vs Q1 shows every note: SPLITTER ONE a 10-for-1 split (unchanged, split-adjusted), REVERSE ROCK a 1-for-20 reverse split under a new CUSIP (paired by name, "CUSIP changed"), NAMEPAIR HOLDINGS a plain CUSIP change with +10% (paired by name), VANTAGE PINE INDUSTRIAL (a made-up issuer on no sample list, its CUSIP mapped to a made-up CIK by `seedSampleSplitsFilings` and excluded by that CIK: shown with the Excluded badge, never in a summary), PRICEMOVE CAPITAL a price-only split note (price x5, shares x0.3: "price suggests 1-for-5 split; check"), KEEPER ONE unchanged, EXITER exited, NEWCOMER new.
- `synthetic_splits_q3` - every `value` reported in thousands by mistake (about 1/1000 of the right figure): the value-units flag for Q3 vs Q2, no split detection; KEEPER ONE added +15%, NEWCOMER trimmed -20%. It has to be a separate quarter: the flag switches split detection off for the whole pair.
