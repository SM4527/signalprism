# Submissions fixtures

Hand-written `CIK##########.json` files (synthetic issuers, made-up accession numbers) in the `filings.recent` shape. `primaryDocument` names a file in `tests/fixtures/form4/`, which the fake SEC server serves.

- `CIK0009000001.json` - three Form 4s (a cluster), an 8-K, and two Form 4s older than the 13-month window (never fetched).
- `CIK0009000006.json` - a Form 4 and its 4/A, plus a Form 3 (ignored).
- `CIK0009000011.json` - one Form 4 whose XML is malformed (stored as `parse_error`).

## Followed-investor filer lists (M10)

- `filer_pershing.json` - a real filer list (not synthetic): the Form 4s, `SCHEDULE 13D/A`, `SC 13D`/`SC 13G` and `13F-HR` rows a followed investor's own list holds, plus unrelated forms (DFAN14A, 425, 13F-NT...). 131 Form 4/4A rows, 5 in the last 12 months before 2026-12-10.
- `CIK0009999001.json` - synthetic `sample-activist` filer list: two Form 4s, a 4/A, a Form 4 at an excluded issuer, one `SCHEDULE 13D/A` (`primaryDocument` names `synthetic_13d_a_plus2.xml` in `tests/fixtures/sched13/`, served by the fake SEC server), one `13F-HR`, a legacy `SC 13G`, a DFAN14A, and a legacy `SC 13D` and a Form 4 older than the 13-month window (neither is recorded). `primaryDocument` names files in `tests/fixtures/form4/`.
