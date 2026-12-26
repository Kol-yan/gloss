-- Why a closed call cost nothing: it was never sent, or the provider refused it.
-- Only these two free the reserved amount. A plain zero is still not trusted, and
-- earlier rows stay as they were, because their reason was not written down.
ALTER TABLE usage_reservations ADD COLUMN unbilled TEXT
  CHECK (unbilled IS NULL OR unbilled IN ('not_sent', 'refused'));
