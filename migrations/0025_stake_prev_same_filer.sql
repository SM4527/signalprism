-- 0.6.1: `prev_stake_pct` compares the same filer's previous filing on the same issuer and class, not the last filing of
-- the investor. The rewrite runs in code right after this file (AFTER_MIGRATION, src/lib/investors/stake-chain.ts): it only
-- updates stored text, never touches notification_log, so nothing is alerted.
SELECT 1;
