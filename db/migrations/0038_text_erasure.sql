-- W3 step 0: server text-erasure machinery (schema only; data work lives in
-- src/server/privacy/text-storage.ts which runs right after this migration).
-- Learner text epoch fences requests started before "forget my texts".
ALTER TABLE learners ADD COLUMN text_epoch INTEGER NOT NULL DEFAULT 0
  CHECK (text_epoch >= 0);
ALTER TABLE check_runs ADD COLUMN text_epoch INTEGER NOT NULL DEFAULT 0
  CHECK (text_epoch >= 0);
ALTER TABLE detect_runs ADD COLUMN text_epoch INTEGER NOT NULL DEFAULT 0
  CHECK (text_epoch >= 0);

-- Durable erasure coordination. One row per key; op_id is a unique erasure
-- number so a checkpoint started before a later erase never clears its duty.
CREATE TABLE erase_state (
  k          TEXT PRIMARY KEY,
  op_id      INTEGER,
  value      TEXT,
  claim      TEXT,
  claim_at   TEXT,
  updated_at TEXT NOT NULL
) STRICT;

-- One AUTOINCREMENT sequence numbers every erasure (forget requests and
-- expiry sweeps alike). erase_state.op_id fences the physical erase; every
-- erase_request binds to the op that performed it.
CREATE TABLE erase_ops (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  kind       TEXT NOT NULL CHECK (kind IN ('forget', 'sweep', 'upgrade')),
  created_at TEXT NOT NULL
) STRICT;

-- One row per "forget my texts" request; no learner text is stored here.
CREATE TABLE erase_requests (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  learner_id   TEXT NOT NULL REFERENCES learners (id) ON DELETE CASCADE,
  op_id        INTEGER NOT NULL REFERENCES erase_ops (id),
  requested_at TEXT NOT NULL,
  completed_at TEXT,
  status       TEXT NOT NULL DEFAULT 'pending'
               CHECK (status IN ('pending', 'done'))
) STRICT;

CREATE INDEX erase_requests_learner_idx ON erase_requests (learner_id, id);
