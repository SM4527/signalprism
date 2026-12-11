# Schedule 13D/13G fixtures

Real (public filings, saved by the user; not chosen from anyone's holdings):

- `0001140361-26-024479.xml` - `SCHEDULE 13D/A` by Pershing Square, amendment 33, six reporting persons (only the first carries a CIK), highest 46.7%, Item 4 under `items1To7/item4/transactionPurpose`.
- `0001193125-26-349143.xml` - `SCHEDULE 13G/A` by Abrams Capital, amendment 7, five reporting persons (highest 11.6%), no person CIKs, Item 4 is an ownership summary (not parsed).

Synthetic (`sample-activist`, filer CIK 0009999001; made-up issuers, people and CIKs; one line each):

- `synthetic_13d_new.xml` - new 13D, 9.8%, Brightwater Analytics (0009700031).
- `synthetic_13d_cedar_orig.xml` - original 13D, 8.0%, Cedar Ridge Foods (0009700032): the previous % of the next file.
- `synthetic_13d_a_below5.xml` - 13D/A, 8.0% to 4.1% (drops below 5%).
- `synthetic_13d_delta_orig.xml` - original 13D, 6.0%, Delta Fern Logistics (0009700033).
- `synthetic_13d_a_plus2.xml` - 13D/A, 6.0% to 8.0% (+2.0 pp).
- `synthetic_13d_a_plus03.xml` - 13D/A, 8.0% to 8.3% (+0.3 pp).
- `synthetic_13d_joint.xml` - joint group at Fable Harbor Energy (0009700034): three reporting persons (LP 9.9% with the investor's CIK, GP LLC 11.4% with no CIK, an individual 11.4% with another CIK); stake is the LP's 9.9%.
- `synthetic_13g_orig.xml` / `synthetic_13g_a.xml` - 13G 5.5% then 13G/A 6.1% at Echo Lantern Media (0009700035).
- `synthetic_13d_excluded.xml` - new 13D, 7.2%, at Simplex Holdings (SMPLX), an excluded issuer for the investor.
- `synthetic_13d_malformed.xml` - truncated XML (`parse_error`); `synthetic_13d_bad_percent.xml` - well-formed but a non-numeric percent (a zod-level surprise).
- Legacy `SC 13D` / `SC 13G` filings have no XML: they are list entries only (see `tests/fixtures/sample/stake-manifest.json`).
