-- 0.6.1: `is_latest` is decided per investor, not per filer. The newest period across the investor's current filers wins;
-- every filer whose newest applied filing is at that period is latest (their holdings are summed). Idempotent.
UPDATE f13_filing SET is_latest = 0 WHERE is_latest <> 0;

UPDATE f13_filing SET is_latest = 1
WHERE id IN (
  WITH best AS (
    SELECT f.id, f.investor_id, f.period_of_report AS period
    FROM f13_filing f
    JOIN investor_filer i ON i.investor_id = f.investor_id AND i.filer_cik = f.filer_cik
    WHERE f.applied = 1
      AND f.id = (SELECT g.id FROM f13_filing g
                  WHERE g.investor_id = f.investor_id AND g.filer_cik = f.filer_cik AND g.applied = 1
                  ORDER BY g.period_of_report DESC, g.filed_at DESC, g.id DESC LIMIT 1)
  )
  SELECT b.id FROM best b WHERE b.period = (SELECT max(b2.period) FROM best b2 WHERE b2.investor_id = b.investor_id)
);
