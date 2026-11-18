-- A per-install journal identity. The id is random and is not derived from hardware.
INSERT INTO settings (key, value)
VALUES ('learning_device_id', lower(hex(randomblob(16))))
ON CONFLICT (key) DO NOTHING;
INSERT INTO settings (key, value)
VALUES ('learning_event_sequence', '0')
ON CONFLICT (key) DO NOTHING;

CREATE TABLE learning_events (
  event_id     TEXT PRIMARY KEY,
  learner_id   TEXT NOT NULL REFERENCES learners (id) ON DELETE CASCADE,
  device_id    TEXT NOT NULL CHECK (length(device_id) = 32 AND device_id NOT GLOB '*[^0-9a-f]*'),
  device_seq   INTEGER NOT NULL CHECK (device_seq > 0),
  kind         TEXT NOT NULL CHECK (kind IN (
                 'evidence', 'own_use', 'practice_answer', 'practice_reaction',
                 'word_hidden', 'word_added', 'word_edited', 'level_selected',
                 'word_check_answer', 'word_introduced', 'word_of_day', 'practice_familiarity',
                 'word_state_seed', 'real_use_sync'
               )),
  occurred_at  TEXT NOT NULL,
  word_id      TEXT,
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
  replayable   INTEGER NOT NULL CHECK (replayable IN (0, 1)),
  CHECK (event_id = device_id || ':' || device_seq),
  UNIQUE (device_id, device_seq)
) STRICT;
CREATE INDEX learning_events_learner_time_idx
  ON learning_events (learner_id, occurred_at, device_id, device_seq);
CREATE INDEX learning_events_word_time_idx
  ON learning_events (learner_id, word_id, occurred_at, device_id, device_seq);

-- Keep the cache key and word label independently so a deleted progress row
-- can be recreated without putting learner text in the transferable journal.
CREATE TABLE learning_word_identity (
  learner_id TEXT NOT NULL REFERENCES learners (id) ON DELETE CASCADE,
  word_id    TEXT NOT NULL,
  text       TEXT NOT NULL,
  normalized TEXT NOT NULL,
  PRIMARY KEY (learner_id, word_id)
) STRICT;
INSERT INTO learning_word_identity (learner_id, word_id, text, normalized)
SELECT learner_id, expression_id, text, normalized FROM word_progress;

ALTER TABLE evidence_events ADD COLUMN learning_event_id TEXT NOT NULL DEFAULT '';
ALTER TABLE evidence_events ADD COLUMN device_id TEXT NOT NULL DEFAULT '';
ALTER TABLE evidence_events ADD COLUMN device_seq INTEGER NOT NULL DEFAULT 0;
ALTER TABLE word_use_events ADD COLUMN learning_event_id TEXT NOT NULL DEFAULT '';
ALTER TABLE word_use_events ADD COLUMN device_id TEXT NOT NULL DEFAULT '';
ALTER TABLE word_use_events ADD COLUMN device_seq INTEGER NOT NULL DEFAULT 0;
ALTER TABLE word_practice_events ADD COLUMN learning_event_id TEXT NOT NULL DEFAULT '';
ALTER TABLE word_practice_events ADD COLUMN device_id TEXT NOT NULL DEFAULT '';
ALTER TABLE word_practice_events ADD COLUMN device_seq INTEGER NOT NULL DEFAULT 0;
ALTER TABLE word_practice_events ADD COLUMN reaction_event_id TEXT NOT NULL DEFAULT '';
ALTER TABLE word_practice_events ADD COLUMN reaction_device_id TEXT NOT NULL DEFAULT '';
ALTER TABLE word_practice_events ADD COLUMN reaction_device_seq INTEGER NOT NULL DEFAULT 0;
ALTER TABLE word_practice_events ADD COLUMN reaction_created_at TEXT;
ALTER TABLE daily_words ADD COLUMN learning_event_id TEXT NOT NULL DEFAULT '';
ALTER TABLE daily_words ADD COLUMN device_id TEXT NOT NULL DEFAULT '';
ALTER TABLE daily_words ADD COLUMN device_seq INTEGER NOT NULL DEFAULT 0;

CREATE TEMP TABLE learning_event_backfill AS
WITH legacy_events AS (
  SELECT
    'evidence_events' AS source_table,
    e.id AS source_id,
    e.learner_id,
    e.created_at AS occurred_at,
    CASE WHEN e.kind IN ('independent_writing', 'independent_speaking') THEN 'own_use' ELSE 'evidence' END AS kind,
    e.expression_id AS word_id,
    json_object(
      'sourceEventId', e.id,
      'evidenceKind', e.kind,
      'attemptId', e.attempt_id,
      'verdict', e.verdict,
      'cue', e.cue,
      'hintUsed', e.hint_used,
      'transcriptEdited', e.transcript_edited,
      'documentId', e.document_id
    ) AS payload_json,
    0 AS replayable,
    0 AS variant
  FROM evidence_events e
  UNION ALL
  SELECT
    'word_use_events', u.id, u.learner_id, u.created_at, 'own_use', u.word_id,
    json_object('sourceEventId', u.id, 'useKind', u.kind, 'documentId', u.document_id),
    0, 0
  FROM word_use_events u
  UNION ALL
  SELECT
    'word_practice_events', p.id, p.learner_id, p.created_at, 'practice_answer', p.expression_id,
    json_object(
      'sourceEventId', p.id,
      'rung', p.rung,
      'productive', p.productive,
      'correct', p.correct,
      'usedHint', p.used_hint,
      'taskType', p.task_type,
      'hintLevel', p.hint_level,
      'responseMs', p.response_ms,
      'aiVerdict', p.ai_verdict
    ),
    0, 0
  FROM word_practice_events p
  UNION ALL
  SELECT
    'word_practice_reactions', p.id, p.learner_id, p.created_at,
    CASE WHEN p.reaction = 'not_relevant' THEN 'word_hidden' ELSE 'practice_reaction' END,
    p.expression_id,
    json_object('sourcePracticeEventId', p.id, 'reaction', p.reaction, 'correct', p.correct, 'simultaneous', 0),
    0, 1
  FROM word_practice_events p
  WHERE p.reaction IS NOT NULL
  UNION ALL
  SELECT
    'daily_words', d.learner_id || ':' || d.day || ':' || d.word_id, d.learner_id,
    d.created_at, 'word_of_day', d.word_id,
    json_object('day', d.day, 'position', d.position, 'wordId', d.word_id),
    0, 0
  FROM daily_words d
  UNION ALL
  SELECT
    'word_check_entries', w.id, w.learner_id, w.created_at, 'word_check_answer', w.id,
    json_object('entryId', w.id, 'level', w.level, 'answer', w.word_check_answer),
    0, 0
  FROM word_check_entries w
  WHERE w.word_check_answer IS NOT NULL
  UNION ALL
  SELECT
    'expressions', x.id, x.learner_id, x.created_at, 'word_added', x.id,
    json_object('expressionId', x.id, 'familiarity', x.familiarity),
    0, 0
  FROM expressions x
  UNION ALL
  SELECT
    'practice_word_familiarity', f.learner_id || ':' || f.expression_id, f.learner_id,
    f.updated_at, 'practice_familiarity', f.expression_id,
    json_object('rating', f.rating),
    0, 0
  FROM practice_word_familiarity f
  UNION ALL
  SELECT
    'learners', l.id, l.id, l.created_at, 'level_selected', NULL,
    json_object('level', l.level),
    0, 0
  FROM learners l
  WHERE l.level IS NOT NULL
  UNION ALL
  SELECT
    'word_progress', p.expression_id, p.learner_id, p.updated_at, 'word_state_seed', p.expression_id,
    json_object(
      'source', p.source,
      'status', p.status,
      'band', p.band,
      'rung', p.rung,
      'productiveAnswers', p.productive_answers,
      'realUseCount', p.real_use_count,
      'realUseDocuments', p.real_use_documents,
      'realUseDays', p.real_use_days,
      'realUseLastAt', p.real_use_last_at,
      'consecutiveErrors', p.consecutive_errors,
      'answers', p.answers,
      'correctAnswers', p.correct_answers,
      'deepKnown', p.deep_known,
      'bland', p.bland,
      'introducedOn', p.introduced_on,
      'lastPracticedAt', p.last_practiced_at,
      'nextAt', p.next_at,
      'wordCheckAnswer', p.word_check_answer,
      'level', p.level,
      'createdAt', p.created_at,
      'updatedAt', p.updated_at
    ),
    1, 0
  FROM word_progress p
), ordered_events AS (
  SELECT *, ROW_NUMBER() OVER (ORDER BY occurred_at, source_table, source_id, variant) AS device_seq
  FROM legacy_events
)
SELECT
  source_table,
  source_id,
  learner_id,
  occurred_at,
  kind,
  word_id,
  payload_json,
  replayable,
  device_seq,
  (SELECT value FROM settings WHERE key = 'learning_device_id') AS device_id,
  (SELECT value FROM settings WHERE key = 'learning_device_id') || ':' || device_seq AS event_id
FROM ordered_events;

INSERT INTO learning_events
  (event_id, learner_id, device_id, device_seq, kind, occurred_at, word_id, payload_json, replayable)
SELECT event_id, learner_id, device_id, device_seq, kind, occurred_at, word_id, payload_json, replayable
FROM learning_event_backfill
ORDER BY device_seq;
UPDATE settings
SET value = CAST((SELECT COALESCE(MAX(device_seq), 0) FROM learning_event_backfill) AS TEXT)
WHERE key = 'learning_event_sequence';

UPDATE evidence_events
SET learning_event_id = (SELECT event_id FROM learning_event_backfill b WHERE b.source_table = 'evidence_events' AND b.source_id = evidence_events.id),
    device_id = (SELECT device_id FROM learning_event_backfill b WHERE b.source_table = 'evidence_events' AND b.source_id = evidence_events.id),
    device_seq = (SELECT device_seq FROM learning_event_backfill b WHERE b.source_table = 'evidence_events' AND b.source_id = evidence_events.id);
UPDATE word_use_events
SET learning_event_id = (SELECT event_id FROM learning_event_backfill b WHERE b.source_table = 'word_use_events' AND b.source_id = word_use_events.id),
    device_id = (SELECT device_id FROM learning_event_backfill b WHERE b.source_table = 'word_use_events' AND b.source_id = word_use_events.id),
    device_seq = (SELECT device_seq FROM learning_event_backfill b WHERE b.source_table = 'word_use_events' AND b.source_id = word_use_events.id);
UPDATE word_practice_events
SET learning_event_id = (SELECT event_id FROM learning_event_backfill b WHERE b.source_table = 'word_practice_events' AND b.source_id = word_practice_events.id),
    device_id = (SELECT device_id FROM learning_event_backfill b WHERE b.source_table = 'word_practice_events' AND b.source_id = word_practice_events.id),
    device_seq = (SELECT device_seq FROM learning_event_backfill b WHERE b.source_table = 'word_practice_events' AND b.source_id = word_practice_events.id);
UPDATE word_practice_events
SET reaction_event_id = (SELECT event_id FROM learning_event_backfill b WHERE b.source_table = 'word_practice_reactions' AND b.source_id = word_practice_events.id),
    reaction_device_id = (SELECT device_id FROM learning_event_backfill b WHERE b.source_table = 'word_practice_reactions' AND b.source_id = word_practice_events.id),
    reaction_device_seq = (SELECT device_seq FROM learning_event_backfill b WHERE b.source_table = 'word_practice_reactions' AND b.source_id = word_practice_events.id),
    reaction_created_at = created_at
WHERE reaction IS NOT NULL;
UPDATE daily_words
SET learning_event_id = (SELECT event_id FROM learning_event_backfill b WHERE b.source_table = 'daily_words' AND b.source_id = daily_words.learner_id || ':' || daily_words.day || ':' || daily_words.word_id),
    device_id = (SELECT device_id FROM learning_event_backfill b WHERE b.source_table = 'daily_words' AND b.source_id = daily_words.learner_id || ':' || daily_words.day || ':' || daily_words.word_id),
    device_seq = (SELECT device_seq FROM learning_event_backfill b WHERE b.source_table = 'daily_words' AND b.source_id = daily_words.learner_id || ':' || daily_words.day || ':' || daily_words.word_id);

CREATE UNIQUE INDEX evidence_events_learning_event_idx ON evidence_events (learning_event_id);
CREATE UNIQUE INDEX word_use_events_learning_event_idx ON word_use_events (learning_event_id);
CREATE UNIQUE INDEX word_practice_events_learning_event_idx ON word_practice_events (learning_event_id);
CREATE UNIQUE INDEX word_practice_events_reaction_event_idx ON word_practice_events (reaction_event_id) WHERE reaction_event_id <> '';
CREATE UNIQUE INDEX daily_words_learning_event_idx ON daily_words (learning_event_id);

CREATE TRIGGER evidence_events_learning_journal_insert
AFTER INSERT ON evidence_events
WHEN NEW.learning_event_id = ''
BEGIN
  UPDATE settings SET value = CAST(value AS INTEGER) + 1 WHERE key = 'learning_event_sequence';
  INSERT INTO learning_events
    (event_id, learner_id, device_id, device_seq, kind, occurred_at, word_id, payload_json, replayable)
  SELECT device_id || ':' || device_seq, NEW.learner_id, device_id, device_seq,
    CASE WHEN NEW.kind IN ('independent_writing', 'independent_speaking') THEN 'own_use' ELSE 'evidence' END,
    NEW.created_at, NEW.expression_id,
    json_object('sourceEventId', NEW.id, 'evidenceKind', NEW.kind, 'attemptId', NEW.attempt_id,
      'verdict', NEW.verdict, 'cue', NEW.cue, 'hintUsed', NEW.hint_used,
      'transcriptEdited', NEW.transcript_edited, 'documentId', NEW.document_id),
    CASE WHEN NEW.kind IN ('independent_writing', 'independent_speaking') THEN 1 ELSE 0 END
  FROM (SELECT value AS device_id FROM settings WHERE key = 'learning_device_id')
  CROSS JOIN (SELECT CAST(value AS INTEGER) AS device_seq FROM settings WHERE key = 'learning_event_sequence');
  UPDATE evidence_events
  SET device_id = (SELECT value FROM settings WHERE key = 'learning_device_id'),
      device_seq = CAST((SELECT value FROM settings WHERE key = 'learning_event_sequence') AS INTEGER),
      learning_event_id = (SELECT value FROM settings WHERE key = 'learning_device_id') || ':' ||
        (SELECT value FROM settings WHERE key = 'learning_event_sequence')
  WHERE id = NEW.id;
END;

CREATE TRIGGER word_use_events_learning_journal_insert
AFTER INSERT ON word_use_events
WHEN NEW.learning_event_id = ''
BEGIN
  UPDATE settings SET value = CAST(value AS INTEGER) + 1 WHERE key = 'learning_event_sequence';
  INSERT INTO learning_events
    (event_id, learner_id, device_id, device_seq, kind, occurred_at, word_id, payload_json, replayable)
  SELECT device_id || ':' || device_seq, NEW.learner_id, device_id, device_seq, 'own_use',
    NEW.created_at, NEW.word_id,
    json_object('sourceEventId', NEW.id, 'useKind', NEW.kind, 'documentId', NEW.document_id), 1
  FROM (SELECT value AS device_id FROM settings WHERE key = 'learning_device_id')
  CROSS JOIN (SELECT CAST(value AS INTEGER) AS device_seq FROM settings WHERE key = 'learning_event_sequence');
  UPDATE word_use_events
  SET device_id = (SELECT value FROM settings WHERE key = 'learning_device_id'),
      device_seq = CAST((SELECT value FROM settings WHERE key = 'learning_event_sequence') AS INTEGER),
      learning_event_id = (SELECT value FROM settings WHERE key = 'learning_device_id') || ':' ||
        (SELECT value FROM settings WHERE key = 'learning_event_sequence')
  WHERE id = NEW.id;
END;

CREATE TRIGGER word_practice_events_learning_journal_insert
AFTER INSERT ON word_practice_events
WHEN NEW.learning_event_id = ''
BEGIN
  UPDATE settings SET value = CAST(value AS INTEGER) + 1 WHERE key = 'learning_event_sequence';
  INSERT INTO learning_events
    (event_id, learner_id, device_id, device_seq, kind, occurred_at, word_id, payload_json, replayable)
  SELECT device_id || ':' || device_seq, NEW.learner_id, device_id, device_seq, 'practice_answer',
    NEW.created_at, NEW.expression_id,
    json_object('sourceEventId', NEW.id, 'rung', NEW.rung, 'productive', NEW.productive,
      'correct', NEW.correct, 'usedHint', NEW.used_hint, 'taskType', NEW.task_type,
      'hintLevel', NEW.hint_level, 'responseMs', NEW.response_ms, 'aiVerdict', NEW.ai_verdict), 1
  FROM (SELECT value AS device_id FROM settings WHERE key = 'learning_device_id')
  CROSS JOIN (SELECT CAST(value AS INTEGER) AS device_seq FROM settings WHERE key = 'learning_event_sequence');
  UPDATE word_practice_events
  SET device_id = (SELECT value FROM settings WHERE key = 'learning_device_id'),
      device_seq = CAST((SELECT value FROM settings WHERE key = 'learning_event_sequence') AS INTEGER),
      learning_event_id = (SELECT value FROM settings WHERE key = 'learning_device_id') || ':' ||
        (SELECT value FROM settings WHERE key = 'learning_event_sequence')
  WHERE id = NEW.id;
  UPDATE settings SET value = CAST(value AS INTEGER) + 1
  WHERE key = 'learning_event_sequence' AND NEW.reaction IS NOT NULL;
  INSERT INTO learning_events
    (event_id, learner_id, device_id, device_seq, kind, occurred_at, word_id, payload_json, replayable)
  SELECT device_id || ':' || device_seq, NEW.learner_id, device_id, device_seq,
    CASE WHEN NEW.reaction = 'not_relevant' THEN 'word_hidden' ELSE 'practice_reaction' END,
    COALESCE(NEW.reaction_created_at, NEW.created_at), NEW.expression_id,
    json_object('sourcePracticeEventId', NEW.id, 'reaction', NEW.reaction, 'correct', NEW.correct,
      'simultaneous', NEW.reaction_created_at IS NULL), 1
  FROM (SELECT value AS device_id FROM settings WHERE key = 'learning_device_id')
  CROSS JOIN (SELECT CAST(value AS INTEGER) AS device_seq FROM settings WHERE key = 'learning_event_sequence')
  WHERE NEW.reaction IS NOT NULL;
  UPDATE word_practice_events
  SET reaction_device_id = (SELECT value FROM settings WHERE key = 'learning_device_id'),
      reaction_device_seq = CAST((SELECT value FROM settings WHERE key = 'learning_event_sequence') AS INTEGER),
      reaction_event_id = (SELECT value FROM settings WHERE key = 'learning_device_id') || ':' ||
        (SELECT value FROM settings WHERE key = 'learning_event_sequence'),
      reaction_created_at = COALESCE(NEW.reaction_created_at, NEW.created_at)
  WHERE id = NEW.id AND NEW.reaction IS NOT NULL;
END;

CREATE TRIGGER word_practice_events_learning_journal_reaction
AFTER UPDATE OF reaction ON word_practice_events
WHEN NEW.reaction IS NOT NULL AND NEW.reaction IS NOT OLD.reaction AND NEW.reaction_event_id = ''
BEGIN
  UPDATE settings SET value = CAST(value AS INTEGER) + 1 WHERE key = 'learning_event_sequence';
  INSERT INTO learning_events
    (event_id, learner_id, device_id, device_seq, kind, occurred_at, word_id, payload_json, replayable)
  SELECT device_id || ':' || device_seq, NEW.learner_id, device_id, device_seq,
    CASE WHEN NEW.reaction = 'not_relevant' THEN 'word_hidden' ELSE 'practice_reaction' END,
    COALESCE(NEW.reaction_created_at, NEW.created_at), NEW.expression_id,
    json_object('sourcePracticeEventId', NEW.id, 'reaction', NEW.reaction, 'correct', NEW.correct,
      'simultaneous', 0), 1
  FROM (SELECT value AS device_id FROM settings WHERE key = 'learning_device_id')
  CROSS JOIN (SELECT CAST(value AS INTEGER) AS device_seq FROM settings WHERE key = 'learning_event_sequence');
  UPDATE word_practice_events
  SET reaction_device_id = (SELECT value FROM settings WHERE key = 'learning_device_id'),
      reaction_device_seq = CAST((SELECT value FROM settings WHERE key = 'learning_event_sequence') AS INTEGER),
      reaction_event_id = (SELECT value FROM settings WHERE key = 'learning_device_id') || ':' ||
        (SELECT value FROM settings WHERE key = 'learning_event_sequence'),
      reaction_created_at = COALESCE(NEW.reaction_created_at, NEW.created_at)
  WHERE id = NEW.id;
END;

CREATE TRIGGER daily_words_learning_journal_insert
AFTER INSERT ON daily_words
WHEN NEW.learning_event_id = ''
BEGIN
  UPDATE settings SET value = CAST(value AS INTEGER) + 1 WHERE key = 'learning_event_sequence';
  INSERT INTO learning_events
    (event_id, learner_id, device_id, device_seq, kind, occurred_at, word_id, payload_json, replayable)
  SELECT device_id || ':' || device_seq, NEW.learner_id, device_id, device_seq, 'word_of_day',
    NEW.created_at, NEW.word_id, json_object('day', NEW.day, 'position', NEW.position, 'wordId', NEW.word_id), 0
  FROM (SELECT value AS device_id FROM settings WHERE key = 'learning_device_id')
  CROSS JOIN (SELECT CAST(value AS INTEGER) AS device_seq FROM settings WHERE key = 'learning_event_sequence');
  UPDATE daily_words
  SET device_id = (SELECT value FROM settings WHERE key = 'learning_device_id'),
      device_seq = CAST((SELECT value FROM settings WHERE key = 'learning_event_sequence') AS INTEGER),
      learning_event_id = (SELECT value FROM settings WHERE key = 'learning_device_id') || ':' ||
        (SELECT value FROM settings WHERE key = 'learning_event_sequence')
  WHERE learner_id = NEW.learner_id AND day = NEW.day AND word_id = NEW.word_id;
END;

CREATE TRIGGER word_progress_learning_identity_insert
AFTER INSERT ON word_progress
BEGIN
  INSERT INTO learning_word_identity (learner_id, word_id, text, normalized)
  VALUES (NEW.learner_id, NEW.expression_id, NEW.text, NEW.normalized)
  ON CONFLICT (learner_id, word_id) DO UPDATE SET
    text = excluded.text,
    normalized = excluded.normalized;
END;

CREATE TRIGGER word_progress_learning_identity_update
AFTER UPDATE OF text, normalized ON word_progress
BEGIN
  INSERT INTO learning_word_identity (learner_id, word_id, text, normalized)
  VALUES (NEW.learner_id, NEW.expression_id, NEW.text, NEW.normalized)
  ON CONFLICT (learner_id, word_id) DO UPDATE SET
    text = excluded.text,
    normalized = excluded.normalized;
END;

CREATE TRIGGER word_progress_learning_journal_seed
AFTER INSERT ON word_progress
WHEN NOT EXISTS (
  SELECT 1 FROM learning_events e
  WHERE e.learner_id = NEW.learner_id AND e.word_id = NEW.expression_id AND e.kind = 'word_state_seed'
)
BEGIN
  UPDATE settings SET value = CAST(value AS INTEGER) + 1 WHERE key = 'learning_event_sequence';
  INSERT INTO learning_events
    (event_id, learner_id, device_id, device_seq, kind, occurred_at, word_id, payload_json, replayable)
  SELECT device_id || ':' || device_seq, NEW.learner_id, device_id, device_seq, 'word_state_seed',
    NEW.created_at, NEW.expression_id,
    json_object(
      'source', NEW.source, 'status', NEW.status, 'band', NEW.band, 'rung', NEW.rung,
      'productiveAnswers', NEW.productive_answers, 'realUseCount', NEW.real_use_count,
      'realUseDocuments', NEW.real_use_documents, 'realUseDays', NEW.real_use_days,
      'realUseLastAt', NEW.real_use_last_at, 'consecutiveErrors', NEW.consecutive_errors,
      'answers', NEW.answers, 'correctAnswers', NEW.correct_answers, 'deepKnown', NEW.deep_known,
      'bland', NEW.bland, 'introducedOn', NEW.introduced_on, 'lastPracticedAt', NEW.last_practiced_at,
      'nextAt', NEW.next_at, 'wordCheckAnswer', NEW.word_check_answer, 'level', NEW.level,
      'createdAt', NEW.created_at, 'updatedAt', NEW.updated_at
    ), 1
  FROM (SELECT value AS device_id FROM settings WHERE key = 'learning_device_id')
  CROSS JOIN (SELECT CAST(value AS INTEGER) AS device_seq FROM settings WHERE key = 'learning_event_sequence');
END;

CREATE TRIGGER expressions_learning_journal_add
AFTER INSERT ON expressions
BEGIN
  UPDATE settings SET value = CAST(value AS INTEGER) + 1 WHERE key = 'learning_event_sequence';
  INSERT INTO learning_events
    (event_id, learner_id, device_id, device_seq, kind, occurred_at, word_id, payload_json, replayable)
  SELECT device_id || ':' || device_seq, NEW.learner_id, device_id, device_seq, 'word_added',
    NEW.created_at, NEW.id, json_object('expressionId', NEW.id, 'familiarity', NEW.familiarity), 0
  FROM (SELECT value AS device_id FROM settings WHERE key = 'learning_device_id')
  CROSS JOIN (SELECT CAST(value AS INTEGER) AS device_seq FROM settings WHERE key = 'learning_event_sequence');
END;

CREATE TRIGGER expressions_learning_journal_edit
AFTER UPDATE OF meaning, source_sentence, familiarity ON expressions
WHEN NEW.meaning IS NOT OLD.meaning OR NEW.source_sentence IS NOT OLD.source_sentence OR NEW.familiarity IS NOT OLD.familiarity
BEGIN
  UPDATE settings SET value = CAST(value AS INTEGER) + 1 WHERE key = 'learning_event_sequence';
  INSERT INTO learning_events
    (event_id, learner_id, device_id, device_seq, kind, occurred_at, word_id, payload_json, replayable)
  SELECT device_id || ':' || device_seq, NEW.learner_id, device_id, device_seq, 'word_edited',
    strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), NEW.id,
    json_object('expressionId', NEW.id,
      'meaningChanged', NEW.meaning IS NOT OLD.meaning,
      'sourceSentenceChanged', NEW.source_sentence IS NOT OLD.source_sentence,
      'familiarityChanged', NEW.familiarity IS NOT OLD.familiarity), 0
  FROM (SELECT value AS device_id FROM settings WHERE key = 'learning_device_id')
  CROSS JOIN (SELECT CAST(value AS INTEGER) AS device_seq FROM settings WHERE key = 'learning_event_sequence');
END;

CREATE TRIGGER practice_word_familiarity_learning_journal_insert
AFTER INSERT ON practice_word_familiarity
BEGIN
  UPDATE settings SET value = CAST(value AS INTEGER) + 1 WHERE key = 'learning_event_sequence';
  INSERT INTO learning_events
    (event_id, learner_id, device_id, device_seq, kind, occurred_at, word_id, payload_json, replayable)
  SELECT device_id || ':' || device_seq, NEW.learner_id, device_id, device_seq, 'practice_familiarity',
    NEW.updated_at, NEW.expression_id, json_object('rating', NEW.rating), 0
  FROM (SELECT value AS device_id FROM settings WHERE key = 'learning_device_id')
  CROSS JOIN (SELECT CAST(value AS INTEGER) AS device_seq FROM settings WHERE key = 'learning_event_sequence');
END;

DROP TABLE learning_event_backfill;
