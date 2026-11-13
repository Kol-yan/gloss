-- One durable evaluation claim per learner and session item prevents a retry
-- from dispatching another paid model request after an uncertain outcome.
CREATE TABLE practice_output_claims (
  learner_id      TEXT NOT NULL REFERENCES learners (id) ON DELETE CASCADE,
  session_item_id TEXT NOT NULL,
  request_hash    TEXT NOT NULL,
  status          TEXT NOT NULL CHECK (status IN ('claimed', 'completed', 'unavailable', 'dont_know')),
  evaluation_json TEXT,
  created_at      TEXT NOT NULL,
  updated_at      TEXT NOT NULL,
  PRIMARY KEY (learner_id, session_item_id),
  FOREIGN KEY (session_item_id, learner_id)
    REFERENCES practice_session_items (id, learner_id) ON DELETE CASCADE,
  CHECK ((status IN ('completed', 'unavailable')) = (evaluation_json IS NOT NULL))
) STRICT;

CREATE INDEX practice_output_claims_status_idx
  ON practice_output_claims (status, updated_at);
