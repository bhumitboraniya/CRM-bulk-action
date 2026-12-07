ALTER TABLE bulk_actions DROP CONSTRAINT bulk_actions_counts_check;
ALTER TABLE bulk_actions ADD CONSTRAINT bulk_actions_counts_check
  CHECK (success >= 0 AND failed >= 0 AND skipped >= 0 AND
    CASE WHEN total IS NULL THEN success + failed + skipped = 0
      ELSE total >= success + failed + skipped END);
