-- Learning events reported by the Mac app.
--
-- The app sends only a word id, an event kind, a UTC day and a program kind.
-- The two non-independent kinds (`assisted_use`, `own_word_wrong`) are stored
-- next to own use but are never counted by the own-use scheduling queries.
-- `program_kind` stays nullable for older rows and dictation, where no program
-- applies; extension writes identify themselves as `browser`.

ALTER TABLE evidence_events ADD COLUMN program_kind TEXT
  CHECK (program_kind IS NULL OR program_kind IN ('browser', 'mail', 'chat', 'documents', 'other'));

CREATE TABLE word_use_events_new (
  id          TEXT PRIMARY KEY,
  learner_id  TEXT NOT NULL REFERENCES learners (id) ON DELETE CASCADE,
  word_id     TEXT NOT NULL,
  kind        TEXT NOT NULL CHECK (kind IN (
                'independent_writing', 'independent_speaking', 'assisted_use', 'own_word_wrong'
              )),
  document_id TEXT NOT NULL CHECK (length(document_id) BETWEEN 1 AND 100),
  created_at  TEXT NOT NULL,
  learning_event_id TEXT NOT NULL DEFAULT '',
  device_id   TEXT NOT NULL DEFAULT '',
  device_seq  INTEGER NOT NULL DEFAULT 0,
  program_kind TEXT CHECK (program_kind IS NULL OR program_kind IN
                ('browser', 'mail', 'chat', 'documents', 'other')),
  FOREIGN KEY (word_id, learner_id) REFERENCES word_progress (expression_id, learner_id) ON DELETE CASCADE
) STRICT;

INSERT INTO word_use_events_new
  (id, learner_id, word_id, kind, document_id, created_at, learning_event_id, device_id, device_seq)
SELECT id, learner_id, word_id, kind, document_id, created_at, learning_event_id, device_id, device_seq
FROM word_use_events;

DROP TABLE word_use_events;
ALTER TABLE word_use_events_new RENAME TO word_use_events;

CREATE UNIQUE INDEX word_use_events_document_idx
  ON word_use_events (learner_id, word_id, kind, document_id);
CREATE INDEX word_use_events_learner_time_idx ON word_use_events (learner_id, created_at);
CREATE UNIQUE INDEX word_use_events_learning_event_idx ON word_use_events (learning_event_id);

DROP TRIGGER evidence_events_learning_journal_insert;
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
      'transcriptEdited', NEW.transcript_edited, 'documentId', NEW.document_id,
      'programKind', NEW.program_kind),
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
  SELECT device_id || ':' || device_seq, NEW.learner_id, device_id, device_seq,
    CASE WHEN NEW.kind IN ('independent_writing', 'independent_speaking') THEN 'own_use' ELSE 'evidence' END,
    NEW.created_at, NEW.word_id,
    CASE WHEN NEW.kind IN ('independent_writing', 'independent_speaking')
      THEN json_object('sourceEventId', NEW.id, 'useKind', NEW.kind,
        'documentId', NEW.document_id, 'programKind', NEW.program_kind)
      ELSE json_object('sourceEventId', NEW.id, 'evidenceKind', NEW.kind,
        'documentId', NEW.document_id, 'programKind', NEW.program_kind) END,
    CASE WHEN NEW.kind IN ('independent_writing', 'independent_speaking') THEN 1 ELSE 0 END
  FROM (SELECT value AS device_id FROM settings WHERE key = 'learning_device_id')
  CROSS JOIN (SELECT CAST(value AS INTEGER) AS device_seq FROM settings WHERE key = 'learning_event_sequence');
  UPDATE word_use_events
  SET device_id = (SELECT value FROM settings WHERE key = 'learning_device_id'),
      device_seq = CAST((SELECT value FROM settings WHERE key = 'learning_event_sequence') AS INTEGER),
      learning_event_id = (SELECT value FROM settings WHERE key = 'learning_device_id') || ':' ||
        (SELECT value FROM settings WHERE key = 'learning_event_sequence')
  WHERE id = NEW.id;
END;
