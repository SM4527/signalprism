-- v0.3.1: stored enrichment ratios and percentages (pe_ttm, pe_at_insider_price, pb, pct_vs_dma, pos_52w) get exactly
-- 4 decimals ("12" becomes "12.0000"). Pure string rewrite, no fetch, NULLs unchanged. SQL cannot do this without
-- floating point, so the rewrite is `normalizeRatioStrings` (src/lib/migrations-code.ts, decimal.js), which db.ts
-- runs in the same transaction right after this file.
SELECT 1;
