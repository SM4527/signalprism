# Form 4 fixtures

Real public filings, one line per file, then synthetic files (`synthetic_*.xml`: real structure, made-up issuers, people and CIKs).

- `AMZN_form4.xml` - many S lines under 10b5-1 (box ticked), with an M exercise and a derivative table.
- `BRK_ownership.xml` - G gift; ticker `BRK.A`; booleans spelled `true/false`.
- `Cat_tm2629746-1_4seq1.xml` - single open-market P purchase with a footnote.
- `Dow_wk-form4_1793220102.xml` - D disposition with footnotes.
- `Exxon_form4.xml` - F tax withholding plus A award; direct and indirect ownership.
- `Googl_ownership.xml` - many G gifts across direct and indirect holdings, ten footnotes.
- `GS_ownership.xml` - P purchase in common stock of a BDC (GSBD); booleans spelled `true/false`.
- `JNJ_wk-form4_1794606870.xml` - M exercise and S sale, with a derivative table.
- `JPMC_doc4.xml` - G gifts, direct and indirect.
- `Meta_ownership.xml` - S sales under 10b5-1 (box ticked), direct and indirect.
- `MSFT_wk-form4_1795563957.xml` - F tax withholding by an officer with a truncated title.
- `NRG_doc4.xml` - A award, indirect ownership.
- `PG_form4.xml` - S sale, direct and indirect.
- `SPG_form4-10012026_071044.xml` - P purchase with a footnote.
- `VZ_wk-form4_1795621978.xml` - S sale under 10b5-1 (box ticked), indirect.

## Synthetic

- `synthetic_ceo_multi_p.xml` - CEO, three P lines (Mon, Mon, Wed) in one bucket; weighted-average price footnote on the last.
- `synthetic_p_mixed_codes.xml` - CFO, same-day Table I M, P, A and F in one bucket; Table II M must not move the baseline.
- `synthetic_new_position.xml` - CFO first buy, owned after equals shares bought; Class A Common Shares.
- `synthetic_joint_filers.xml` - two 10% owners on one filing, indirect, same line.
- `synthetic_indirect_natures.xml` - P in direct, By Family Trust and By Spouse buckets.
- `synthetic_no_price.xml` - P line with an empty price.
- `synthetic_p_10b5_box.xml` - P with the 10b5-1 box ticked.
- `synthetic_p_10b5_footnote.xml` - box unticked, footnote mentions a 10b5-1 plan.
- `synthetic_amendment_4a.xml` - document type 4/A.
- `synthetic_ticker_none.xml` - issuer ticker `NONE`.
- `synthetic_non_common.xml` - P of Series A Preferred Stock.
- `synthetic_holiday_week.xml` - CEO P on Wed 2026-11-25, Thanksgiving week.
- `synthetic_conversion_no_p.xml` - C conversion in both tables, no P.
- `synthetic_malformed.xml` - truncated XML.
- `synthetic_missing_issuer.xml` - valid XML without an issuer element.
- `synthetic_cluster_director.xml` - ACME director P on 2026-11-16; joins the ACME CEO and CFO buys as a third insider in one cluster.
- `synthetic_amendment_original.xml` - the Form 4 that `synthetic_amendment_4a.xml` amends (300 shares, 4/A has 400).
- `synthetic_late_ceo.xml` - CEO P of $160K; filed with a manifest lag of more than two business days.
- `synthetic_holdings_elsewhere.xml` - director P of 2,500 in an indirect bucket (9,000 after) with `nonDerivativeHolding` rows: 24,032 direct, the same indirect bucket again (not double counted) and a different security (ignored).
- `synthetic_new_entity_holdings.xml` - CFO P of 1,000 through a new entity (1,000 after) while 5,000 are held directly: not a new position.
- `synthetic_table2_no_coding.xml` - CEO P in Table I plus a `derivativeTransaction` without `transactionCoding`; the filing must parse with a warning.
- `synthetic_espp.xml` - CFO, two P lines (2026-10-15, 2026-10-30), both ESPP: the first with the real footnote wording "purchased by the administrator of the issuer's Employee Stock Purchase Plan ... terms predetermined by the issuer", the second "purchased and held under the issuer's Employee Stock Purchase Plan"; a plan buy.
- `synthetic_espp_mixed.xml` - CEO, one discretionary P of 5,000 and one ESPP P of 80 in one filing; only the discretionary line makes the signal.
- `synthetic_drip.xml` - director, one P of 15 shares with a dividend reinvestment plan (DRIP) footnote; a plan buy.
- `synthetic_foreign_issuer.xml` - CEO, three P lines at a made-up foreign issuer (CIK 0009100101) whose Form 4 ticker is the OTC line `MOPTF`; its companyfacts is IFRS in a non-US currency (`companyfacts/synthetic_raw/foreign_ifrs.json`) and `MOPT` is its exchange-listed line.
- `synthetic_round_trip_10pct.xml` - a 10% owner (made-up fund, HLCM) buys 50,000 and sells 50,000 on the same day in one filing: a round trip.
- `synthetic_partial_sale.xml` - a 10% owner buys 10,000 and sells 3,000 the same day: not a round trip, `sold_same_day_shares` 3000.
- `synthetic_sale_next_day.xml` - a 10% owner buys 20,000 on 2026-11-18 and sells 20,000 on 2026-11-19 in the same filing: not a round trip.
- `synthetic_round_trip_ceo.xml` - a CEO buys 30,000 and sells 30,000 the same day: flagged too (the rule ignores role).
- `synthetic_round_trip_threshold.xml` - a CEO buys 10,000 and sells exactly 9,000 the same day: sold equals 0.9 x bought, so a round trip (the ratio is inclusive).
- `synthetic_round_trip_no_price.xml` - a 10% owner buys 40,000 and sells 40,000 the same day, the S line without a price: still a round trip (shares decide).
- `synthetic_returns_acmr.xml`, `synthetic_returns_bfld.xml`, `synthetic_returns_dnmf.xml`, `synthetic_returns_jnpr.xml` - one officer P purchase each by a made-up insider at an existing sample issuer (JNPR has no other signal, so the fourth joins no cluster and moves no first-buy flag; it makes the sample Score check "All" row reach n = 10 at 30 days); the sample manifest files them 105, 112, 133 and 105 days (plus up to 6) before the seed date (`ageDays`) so returns after filing show `ok` at both horizons. New people, so no existing score, cluster or first-buy flag changes.

## Synthetic: followed investor (M10, filer `sample-activist`, CIK 0009999001)

- `synthetic_investor_buy_large.xml` - Sample Activist LP, 10% owner, P of 400,000 sh at $4.50 = $1.8M at Ironwood Packaging (IRWP); not on the watch list.
- `synthetic_investor_buy_large_4a.xml` - the 4/A of the file above: 800,000 sh (value doubles, over the 20% repush line).
- `synthetic_investor_buy_small.xml` - same investor, P of $400K at Larkspur Dental (LRKD): below the $1M investor threshold.
- `synthetic_investor_excluded.xml` - same investor, P of $3M at Simplex Holdings (SMPLX), an excluded issuer for it.
- `synthetic_investor_joint.xml` - Sample Activist LP and Sample Activist GP LLC (joint filers), P of $1.8M at Marlow Textiles (MRLW): one push.
- `synthetic_investor_director.xml` - the investor as a director (not 10% owner), P of $1.5M at Pinecrest Biologics (PNCR): matches the director rule and the investor rule.
- `synthetic_investor_late.xml` - P of $1.5M at Quarrystone Materials (QRYS) filed 5 business days after the trade (late).
- `synthetic_two_class_derivative.xml` - two-class issuer: Class A (~$700K a share) bought in Table II (convertible into Class B, no conversion price or dates), a Class B holding row, officerTitle "See Remarks" with the CEO title in `<remarks>`.
- `synthetic_two_class_not_purchases.xml` - Table II P lines that are not purchases: an option with a conversion price and dates, a warrant title, a zero-price Class A line, and a Class A sale.
- `synthetic_two_class_class_b.xml` - the same issuer's Class B bought in Table I at ~$594 by a CFO (the existing path, unchanged).
- `synthetic_see_remarks_other.xml` - officerTitle "see remarks" (lower case) with an unrecognized remarks title: the role stays OTHER_OFFICER.
- `synthetic_two_class_derivative_coo.xml` - the sample stack's copy of the two-class Class A buy with a COO title in `<remarks>` (score 7, so the default screenshot view stays the same).
- `synthetic_qzm_espp_1.xml` to `synthetic_qzm_espp_5.xml` - sample stack: one ESPP buy each at a made-up issuer (Quartzmere Semiconductor, CIK 0009000047, filed as the OTC line `QZMWF`, listed as `QZM`); three insiders on 2026-11-18 and two of them on 2026-10-14, so a month view has two groups whatever the date shift.
- `synthetic_ads_mixed.xml` - sample stack: a director at Quartzmere buys 300 American Depositary Shares and, under the ESPP, 50 common shares in one filing; the signal is the ADS line and is tagged `ADS`.
- `synthetic_ads_common_only.xml` - test only: a common-share buy in a filing that also reports an ADS holding and the footnote defining the ADS; no `ADS` tag.
