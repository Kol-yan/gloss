-- The journal identity used to be one row in settings for the whole server, so
-- every learner sharing a database wrote events under the same device id and a
-- single sequence. Give each learner its own random device id and sequence.
--
-- Existing events keep the device id and sequence they were written with. Only
-- learners are backfilled here, so the old journal rows, their source links and
-- the exported files stay unchanged.

ALTER TABLE learners ADD COLUMN learning_device_id TEXT NOT NULL DEFAULT '';
ALTER TABLE learners ADD COLUMN learning_event_sequence INTEGER NOT NULL DEFAULT 0;

UPDATE learners
SET learning_device_id = lower(hex(randomblob(16)))
WHERE learning_device_id = '';

CREATE UNIQUE INDEX learners_learning_device_idx ON learners (learning_device_id);

-- New learners get their identity in the same transaction as the insert.
CREATE TRIGGER learners_learning_device_identity_insert
AFTER INSERT ON learners
WHEN NEW.learning_device_id = ''
BEGIN
  UPDATE learners SET learning_device_id = lower(hex(randomblob(16))) WHERE id = NEW.id;
END;

DROP TRIGGER IF EXISTS evidence_events_learning_journal_insert;
DROP TRIGGER IF EXISTS word_use_events_learning_journal_insert;
DROP TRIGGER IF EXISTS word_practice_events_learning_journal_insert;
DROP TRIGGER IF EXISTS word_practice_events_learning_journal_reaction;
DROP TRIGGER IF EXISTS daily_words_learning_journal_insert;
DROP TRIGGER IF EXISTS word_progress_learning_journal_seed;
DROP TRIGGER IF EXISTS expressions_learning_journal_add;
DROP TRIGGER IF EXISTS expressions_learning_journal_edit;
DROP TRIGGER IF EXISTS practice_word_familiarity_learning_journal_insert;

CREATE TRIGGER evidence_events_learning_journal_insert
AFTER INSERT ON evidence_events
WHEN NEW.learning_event_id = ''
BEGIN
  UPDATE learners SET learning_event_sequence = learning_event_sequence + 1 WHERE id = NEW.learner_id;
  INSERT INTO learning_events
    (event_id, learner_id, device_id, device_seq, kind, occurred_at, word_id, payload_json, replayable)
  SELECT learning_device_id || ':' || learning_event_sequence, NEW.learner_id,
    learning_device_id, learning_event_sequence,
    CASE WHEN NEW.kind IN ('independent_writing', 'independent_speaking') THEN 'own_use' ELSE 'evidence' END,
    NEW.created_at, NEW.expression_id,
    json_object('sourceEventId', NEW.id, 'evidenceKind', NEW.kind, 'attemptId', NEW.attempt_id,
      'verdict', NEW.verdict, 'cue', NEW.cue, 'hintUsed', NEW.hint_used,
      'transcriptEdited', NEW.transcript_edited, 'documentId', NEW.document_id,
      'programKind', NEW.program_kind),
    CASE WHEN NEW.kind IN ('independent_writing', 'independent_speaking') THEN 1 ELSE 0 END
  FROM learners WHERE id = NEW.learner_id;
  UPDATE evidence_events
  SET device_id = (SELECT learning_device_id FROM learners WHERE id = NEW.learner_id),
      device_seq = (SELECT learning_event_sequence FROM learners WHERE id = NEW.learner_id),
      learning_event_id = (SELECT learning_device_id || ':' || learning_event_sequence
        FROM learners WHERE id = NEW.learner_id)
  WHERE id = NEW.id;
END;

CREATE TRIGGER word_use_events_learning_journal_insert
AFTER INSERT ON word_use_events
WHEN NEW.learning_event_id = ''
BEGIN
  UPDATE learners SET learning_event_sequence = learning_event_sequence + 1 WHERE id = NEW.learner_id;
  INSERT INTO learning_events
    (event_id, learner_id, device_id, device_seq, kind, occurred_at, word_id, payload_json, replayable)
  SELECT learning_device_id || ':' || learning_event_sequence, NEW.learner_id,
    learning_device_id, learning_event_sequence,
    CASE WHEN NEW.kind IN ('independent_writing', 'independent_speaking') THEN 'own_use' ELSE 'evidence' END,
    NEW.created_at, NEW.word_id,
    CASE WHEN NEW.kind IN ('independent_writing', 'independent_speaking')
      THEN json_object('sourceEventId', NEW.id, 'useKind', NEW.kind,
        'documentId', NEW.document_id, 'programKind', NEW.program_kind)
      ELSE json_object('sourceEventId', NEW.id, 'evidenceKind', NEW.kind,
        'documentId', NEW.document_id, 'programKind', NEW.program_kind) END,
    CASE WHEN NEW.kind IN ('independent_writing', 'independent_speaking') THEN 1 ELSE 0 END
  FROM learners WHERE id = NEW.learner_id;
  UPDATE word_use_events
  SET device_id = (SELECT learning_device_id FROM learners WHERE id = NEW.learner_id),
      device_seq = (SELECT learning_event_sequence FROM learners WHERE id = NEW.learner_id),
      learning_event_id = (SELECT learning_device_id || ':' || learning_event_sequence
        FROM learners WHERE id = NEW.learner_id)
  WHERE id = NEW.id;
END;

CREATE TRIGGER word_practice_events_learning_journal_insert
AFTER INSERT ON word_practice_events
WHEN NEW.learning_event_id = ''
BEGIN
  UPDATE learners SET learning_event_sequence = learning_event_sequence + 1 WHERE id = NEW.learner_id;
  INSERT INTO learning_events
    (event_id, learner_id, device_id, device_seq, kind, occurred_at, word_id, payload_json, replayable)
  SELECT learning_device_id || ':' || learning_event_sequence, NEW.learner_id,
    learning_device_id, learning_event_sequence, 'practice_answer',
    NEW.created_at, NEW.expression_id,
    json_object('sourceEventId', NEW.id, 'rung', NEW.rung, 'productive', NEW.productive,
      'correct', NEW.correct, 'usedHint', NEW.used_hint, 'taskType', NEW.task_type,
      'hintLevel', NEW.hint_level, 'responseMs', NEW.response_ms, 'aiVerdict', NEW.ai_verdict), 1
  FROM learners WHERE id = NEW.learner_id;
  UPDATE word_practice_events
  SET device_id = (SELECT learning_device_id FROM learners WHERE id = NEW.learner_id),
      device_seq = (SELECT learning_event_sequence FROM learners WHERE id = NEW.learner_id),
      learning_event_id = (SELECT learning_device_id || ':' || learning_event_sequence
        FROM learners WHERE id = NEW.learner_id)
  WHERE id = NEW.id;
  UPDATE learners SET learning_event_sequence = learning_event_sequence + 1
  WHERE id = NEW.learner_id AND NEW.reaction IS NOT NULL;
  INSERT INTO learning_events
    (event_id, learner_id, device_id, device_seq, kind, occurred_at, word_id, payload_json, replayable)
  SELECT learning_device_id || ':' || learning_event_sequence, NEW.learner_id,
    learning_device_id, learning_event_sequence,
    CASE WHEN NEW.reaction = 'not_relevant' THEN 'word_hidden' ELSE 'practice_reaction' END,
    COALESCE(NEW.reaction_created_at, NEW.created_at), NEW.expression_id,
    json_object('sourcePracticeEventId', NEW.id, 'reaction', NEW.reaction, 'correct', NEW.correct,
      'simultaneous', NEW.reaction_created_at IS NULL), 1
  FROM learners WHERE id = NEW.learner_id AND NEW.reaction IS NOT NULL;
  UPDATE word_practice_events
  SET reaction_device_id = (SELECT learning_device_id FROM learners WHERE id = NEW.learner_id),
      reaction_device_seq = (SELECT learning_event_sequence FROM learners WHERE id = NEW.learner_id),
      reaction_event_id = (SELECT learning_device_id || ':' || learning_event_sequence
        FROM learners WHERE id = NEW.learner_id),
      reaction_created_at = COALESCE(NEW.reaction_created_at, NEW.created_at)
  WHERE id = NEW.id AND NEW.reaction IS NOT NULL;
END;

CREATE TRIGGER word_practice_events_learning_journal_reaction
AFTER UPDATE OF reaction ON word_practice_events
WHEN NEW.reaction IS NOT NULL AND NEW.reaction IS NOT OLD.reaction AND NEW.reaction_event_id = ''
BEGIN
  UPDATE learners SET learning_event_sequence = learning_event_sequence + 1 WHERE id = NEW.learner_id;
  INSERT INTO learning_events
    (event_id, learner_id, device_id, device_seq, kind, occurred_at, word_id, payload_json, replayable)
  SELECT learning_device_id || ':' || learning_event_sequence, NEW.learner_id,
    learning_device_id, learning_event_sequence,
    CASE WHEN NEW.reaction = 'not_relevant' THEN 'word_hidden' ELSE 'practice_reaction' END,
    COALESCE(NEW.reaction_created_at, NEW.created_at), NEW.expression_id,
    json_object('sourcePracticeEventId', NEW.id, 'reaction', NEW.reaction, 'correct', NEW.correct,
      'simultaneous', 0), 1
  FROM learners WHERE id = NEW.learner_id;
  UPDATE word_practice_events
  SET reaction_device_id = (SELECT learning_device_id FROM learners WHERE id = NEW.learner_id),
      reaction_device_seq = (SELECT learning_event_sequence FROM learners WHERE id = NEW.learner_id),
      reaction_event_id = (SELECT learning_device_id || ':' || learning_event_sequence
        FROM learners WHERE id = NEW.learner_id),
      reaction_created_at = COALESCE(NEW.reaction_created_at, NEW.created_at)
  WHERE id = NEW.id;
END;

CREATE TRIGGER daily_words_learning_journal_insert
AFTER INSERT ON daily_words
WHEN NEW.learning_event_id = ''
BEGIN
  UPDATE learners SET learning_event_sequence = learning_event_sequence + 1 WHERE id = NEW.learner_id;
  INSERT INTO learning_events
    (event_id, learner_id, device_id, device_seq, kind, occurred_at, word_id, payload_json, replayable)
  SELECT learning_device_id || ':' || learning_event_sequence, NEW.learner_id,
    learning_device_id, learning_event_sequence, 'word_of_day',
    NEW.created_at, NEW.word_id, json_object('day', NEW.day, 'position', NEW.position, 'wordId', NEW.word_id), 0
  FROM learners WHERE id = NEW.learner_id;
  UPDATE daily_words
  SET device_id = (SELECT learning_device_id FROM learners WHERE id = NEW.learner_id),
      device_seq = (SELECT learning_event_sequence FROM learners WHERE id = NEW.learner_id),
      learning_event_id = (SELECT learning_device_id || ':' || learning_event_sequence
        FROM learners WHERE id = NEW.learner_id)
  WHERE learner_id = NEW.learner_id AND day = NEW.day AND word_id = NEW.word_id;
END;

CREATE TRIGGER word_progress_learning_journal_seed
AFTER INSERT ON word_progress
WHEN NOT EXISTS (
  SELECT 1 FROM learning_events e
  WHERE e.learner_id = NEW.learner_id AND e.word_id = NEW.expression_id AND e.kind = 'word_state_seed'
)
BEGIN
  UPDATE learners SET learning_event_sequence = learning_event_sequence + 1 WHERE id = NEW.learner_id;
  INSERT INTO learning_events
    (event_id, learner_id, device_id, device_seq, kind, occurred_at, word_id, payload_json, replayable)
  SELECT learning_device_id || ':' || learning_event_sequence, NEW.learner_id,
    learning_device_id, learning_event_sequence, 'word_state_seed',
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
  FROM learners WHERE id = NEW.learner_id;
END;

CREATE TRIGGER expressions_learning_journal_add
AFTER INSERT ON expressions
BEGIN
  UPDATE learners SET learning_event_sequence = learning_event_sequence + 1 WHERE id = NEW.learner_id;
  INSERT INTO learning_events
    (event_id, learner_id, device_id, device_seq, kind, occurred_at, word_id, payload_json, replayable)
  SELECT learning_device_id || ':' || learning_event_sequence, NEW.learner_id,
    learning_device_id, learning_event_sequence, 'word_added',
    NEW.created_at, NEW.id, json_object('expressionId', NEW.id, 'familiarity', NEW.familiarity), 0
  FROM learners WHERE id = NEW.learner_id;
END;

CREATE TRIGGER expressions_learning_journal_edit
AFTER UPDATE OF meaning, source_sentence, familiarity ON expressions
WHEN NEW.meaning IS NOT OLD.meaning OR NEW.source_sentence IS NOT OLD.source_sentence OR NEW.familiarity IS NOT OLD.familiarity
BEGIN
  UPDATE learners SET learning_event_sequence = learning_event_sequence + 1 WHERE id = NEW.learner_id;
  INSERT INTO learning_events
    (event_id, learner_id, device_id, device_seq, kind, occurred_at, word_id, payload_json, replayable)
  SELECT learning_device_id || ':' || learning_event_sequence, NEW.learner_id,
    learning_device_id, learning_event_sequence, 'word_edited',
    strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), NEW.id,
    json_object('expressionId', NEW.id,
      'meaningChanged', NEW.meaning IS NOT OLD.meaning,
      'sourceSentenceChanged', NEW.source_sentence IS NOT OLD.source_sentence,
      'familiarityChanged', NEW.familiarity IS NOT OLD.familiarity), 0
  FROM learners WHERE id = NEW.learner_id;
END;

CREATE TRIGGER practice_word_familiarity_learning_journal_insert
AFTER INSERT ON practice_word_familiarity
BEGIN
  UPDATE learners SET learning_event_sequence = learning_event_sequence + 1 WHERE id = NEW.learner_id;
  INSERT INTO learning_events
    (event_id, learner_id, device_id, device_seq, kind, occurred_at, word_id, payload_json, replayable)
  SELECT learning_device_id || ':' || learning_event_sequence, NEW.learner_id,
    learning_device_id, learning_event_sequence, 'practice_familiarity',
    NEW.updated_at, NEW.expression_id, json_object('rating', NEW.rating), 0
  FROM learners WHERE id = NEW.learner_id;
END;
