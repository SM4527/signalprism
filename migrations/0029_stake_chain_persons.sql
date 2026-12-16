-- 0.6.2: stake chains follow the reporting persons of each filing (all stake_person rows) and the full CUSIP (or the
-- investor's only known one), not filer_cik and the first six CUSIP characters. `prev_stake_pct` is rewritten in code right
-- after this file (AFTER_MIGRATION, src/lib/investors/stake-chain.ts): it only updates stored text, never touches
-- notification_log, so nothing is alerted and no badge changes.
SELECT 1;
