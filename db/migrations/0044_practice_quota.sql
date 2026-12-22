-- migrate:foreign-keys-off
-- Practice gets its own daily allowance, separate from sentence checking.
-- SQLite cannot change the kind CHECK in place, so the ledger is rebuilt with
-- every column. Rows of the practice roles move to the new kind: a request
-- counted today keeps one row, so it is neither lost nor counted twice.
CREATE TABLE usage_reservations_new (
  id                   TEXT PRIMARY KEY,
  learner_id           TEXT NOT NULL REFERENCES learners (id),
  kind                 TEXT NOT NULL CHECK (kind IN ('proofread', 'detect', 'evaluate', 'practice', 'asrSeconds')),
  request_id           TEXT NOT NULL,
  units                INTEGER NOT NULL CHECK (units >= 1),
  max_cost_micros      INTEGER NOT NULL CHECK (max_cost_micros >= 0),
  actual_cost_micros   INTEGER CHECK (actual_cost_micros IS NULL OR actual_cost_micros >= 0),
  status               TEXT NOT NULL DEFAULT 'reserved'
                       CHECK (status IN ('reserved', 'settled', 'unknown')),
  created_at           TEXT NOT NULL,
  settled_at           TEXT,
  funding_source       TEXT NOT NULL DEFAULT 'hosted'
                       CHECK (funding_source IN ('hosted', 'byok')),
  role                 TEXT NOT NULL DEFAULT 'unknown',
  reported_cost_micros INTEGER
                       CHECK (reported_cost_micros IS NULL OR reported_cost_micros > 0),
  UNIQUE (learner_id, kind, request_id),
  CHECK ((status = 'settled') = (actual_cost_micros IS NOT NULL))
) STRICT;

INSERT INTO usage_reservations_new
  (id, learner_id, kind, request_id, units, max_cost_micros, actual_cost_micros,
   status, created_at, settled_at, funding_source, role, reported_cost_micros)
SELECT id, learner_id,
       CASE WHEN kind = 'detect'
              AND role IN ('practice_pool', 'practice_quality', 'practice_translation', 'word_meaning')
            THEN 'practice' ELSE kind END,
       request_id, units, max_cost_micros, actual_cost_micros,
       status, created_at, settled_at, funding_source, role, reported_cost_micros
FROM usage_reservations
ORDER BY rowid;

DROP TABLE usage_reservations;
ALTER TABLE usage_reservations_new RENAME TO usage_reservations;

CREATE INDEX usage_reservations_created_idx ON usage_reservations (created_at);
CREATE INDEX usage_reservations_learner_kind_idx
  ON usage_reservations (learner_id, kind, created_at);
CREATE INDEX usage_reservations_open_idx
  ON usage_reservations (created_at) WHERE status = 'reserved';

CREATE TRIGGER reservations_funding_immutable
BEFORE UPDATE OF funding_source ON usage_reservations
WHEN NEW.funding_source != OLD.funding_source
BEGIN
  SELECT RAISE(ABORT, 'Reservation funding cannot change');
END;
