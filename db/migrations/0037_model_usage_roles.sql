-- Per-operation usage: one row per learner, day, provider, model, task and role
-- (the reservation role of the call). model_usage_daily stays as it is and is
-- written in the same transaction, so the two totals reconcile.
--
-- Counting rules:
--   requests           every provider attempt, including refusals;
--   answers            attempts that returned an answer;
--   measured_responses answers that reported token counts (the average's denominator);
--   fallback_switches  attempts made by the fallback route;
--   output_tokens      full output, reasoning included; reasoning_tokens is a part of it.
-- Tokens come only from measured responses, so an attempt without counts adds zero.
CREATE TABLE model_usage_role_daily (
  learner_id         TEXT NOT NULL REFERENCES learners (id) ON DELETE CASCADE,
  day                TEXT NOT NULL CHECK (day GLOB '????-??-??'),
  provider           TEXT NOT NULL,
  model              TEXT NOT NULL CHECK (length(model) BETWEEN 1 AND 200),
  task               TEXT NOT NULL CHECK (task IN ('dictation', 'writing', 'practice')),
  role               TEXT NOT NULL CHECK (length(role) BETWEEN 1 AND 64),
  requests           INTEGER NOT NULL CHECK (requests >= 0),
  answers            INTEGER NOT NULL CHECK (answers >= 0 AND answers <= requests),
  measured_responses INTEGER NOT NULL CHECK (measured_responses >= 0 AND measured_responses <= answers),
  fallback_switches  INTEGER NOT NULL CHECK (fallback_switches >= 0 AND fallback_switches <= requests),
  input_tokens       INTEGER NOT NULL CHECK (input_tokens >= 0),
  cache_read_tokens  INTEGER NOT NULL CHECK (cache_read_tokens >= 0 AND cache_read_tokens <= input_tokens),
  output_tokens      INTEGER NOT NULL CHECK (output_tokens >= 0),
  reasoning_tokens   INTEGER NOT NULL CHECK (reasoning_tokens >= 0 AND reasoning_tokens <= output_tokens),
  PRIMARY KEY (learner_id, day, provider, model, task, role)
) STRICT;

-- Written per check by the request log; rows from before this migration stay null.
ALTER TABLE check_runs ADD COLUMN client TEXT
  CHECK (client IS NULL OR client IN ('desktop', 'extension', 'web'));
ALTER TABLE check_runs ADD COLUMN cached_tokens INTEGER
  CHECK (cached_tokens IS NULL OR cached_tokens >= 0);
