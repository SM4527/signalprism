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
- `synthetic_nt_unfollowed` - 13F-NT naming a manager (`0009999777`, 028-77777) that is not one of the investor's filers: `reported_by_unfollowed` flag.
- `synthetic_nt_filenumber` - 13F-NT naming a manager by 13F file number only (no CIK, 028-99002): matched against the file number the second filer states on its own filings.
- `synthetic_hr_combination` - 13F COMBINATION REPORT (same table as `synthetic_hr_mixed`): lists `0009999002` in `summaryPage/otherManagers2Info` (included in this table) and an unrelated manager on the cover.
