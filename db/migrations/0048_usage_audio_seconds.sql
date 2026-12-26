-- Seconds of speech per operation, so Usage can show how long dictation was.
--   audio_seconds            the seconds that are known;
--   audio_unknown_requests   speech requests whose length is not known.
-- Earlier rows never stored the length, so all their speech requests are unknown.
ALTER TABLE model_usage_role_daily ADD COLUMN audio_seconds REAL NOT NULL DEFAULT 0
  CHECK (audio_seconds >= 0);
ALTER TABLE model_usage_role_daily ADD COLUMN audio_unknown_requests INTEGER NOT NULL DEFAULT 0
  CHECK (audio_unknown_requests >= 0);
UPDATE model_usage_role_daily SET audio_unknown_requests = requests WHERE task = 'dictation';
