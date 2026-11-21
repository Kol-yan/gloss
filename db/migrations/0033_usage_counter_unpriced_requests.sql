ALTER TABLE model_usage_daily ADD COLUMN unpriced_requests INTEGER
  CHECK (unpriced_requests IS NULL OR unpriced_requests >= 0);

-- Earlier rows only kept a yes/no flag, so the exact count is unavailable
-- whenever that flag was set. Leave those counts null instead of guessing.
UPDATE model_usage_daily
SET unpriced_requests = 0
WHERE price_unknown = 0;
