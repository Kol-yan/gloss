-- Practice keeps the priority engine's word and return schedule, while storing
-- the richer task, hint, familiarity and answer evidence beside each session.
ALTER TABLE practice_session_items ADD COLUMN task_type TEXT NOT NULL DEFAULT 'meaning_recognition'
  CHECK (task_type IN ('cloze', 'meaning_recognition', 'definition_match', 'collocation_fill',
    'meaning_to_word', 'define_in_own_words', 'use_in_sentence'));
ALTER TABLE practice_session_items ADD COLUMN hint_level INTEGER NOT NULL DEFAULT 0 CHECK (hint_level BETWEEN 0 AND 3);
ALTER TABLE practice_session_items ADD COLUMN familiarity_rating TEXT
  CHECK (familiarity_rating IS NULL OR familiarity_rating IN
    ('unknown', 'seen_in_context', 'know_not_using', 'actively_using'));
ALTER TABLE practice_session_items ADD COLUMN response_ms INTEGER CHECK (response_ms IS NULL OR response_ms >= 0);
ALTER TABLE practice_session_items ADD COLUMN output_evaluation_json TEXT;

ALTER TABLE word_practice_events ADD COLUMN task_type TEXT
  CHECK (task_type IS NULL OR task_type IN ('cloze', 'meaning_recognition', 'definition_match', 'collocation_fill',
    'meaning_to_word', 'define_in_own_words', 'use_in_sentence'));
ALTER TABLE word_practice_events ADD COLUMN hint_level INTEGER NOT NULL DEFAULT 0 CHECK (hint_level BETWEEN 0 AND 3);
ALTER TABLE word_practice_events ADD COLUMN response_ms INTEGER CHECK (response_ms IS NULL OR response_ms >= 0);
ALTER TABLE word_practice_events ADD COLUMN ai_verdict TEXT
  CHECK (ai_verdict IS NULL OR ai_verdict IN ('pass', 'almost', 'fail', 'unavailable'));

CREATE TABLE practice_word_data (
  learner_id       TEXT NOT NULL REFERENCES learners (id) ON DELETE CASCADE,
  expression_id    TEXT NOT NULL,
  origin           TEXT,
  morphology       TEXT,
  part_of_speech   TEXT,
  collocations_json TEXT NOT NULL DEFAULT '[]',
  confusables_json TEXT NOT NULL DEFAULT '[]',
  translation      TEXT,
  source            TEXT NOT NULL DEFAULT 'fallback' CHECK (source IN ('starter', 'model', 'fallback')),
  updated_at        TEXT NOT NULL,
  PRIMARY KEY (learner_id, expression_id),
  FOREIGN KEY (expression_id, learner_id)
    REFERENCES word_progress (expression_id, learner_id) ON DELETE CASCADE
) STRICT;

CREATE TABLE practice_word_familiarity (
  learner_id    TEXT NOT NULL REFERENCES learners (id) ON DELETE CASCADE,
  expression_id TEXT NOT NULL,
  rating        TEXT NOT NULL CHECK (rating IN
    ('unknown', 'seen_in_context', 'know_not_using', 'actively_using')),
  first_seen_at TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  PRIMARY KEY (learner_id, expression_id),
  FOREIGN KEY (expression_id, learner_id)
    REFERENCES word_progress (expression_id, learner_id) ON DELETE CASCADE
) STRICT;

CREATE TABLE practice_feedback_events (
  id              TEXT PRIMARY KEY,
  learner_id      TEXT NOT NULL,
  session_item_id TEXT NOT NULL,
  expression_id   TEXT NOT NULL,
  action          TEXT NOT NULL CHECK (action IN ('like_topic', 'ai_verdict_disagreed')),
  created_at      TEXT NOT NULL,
  UNIQUE (session_item_id, action),
  FOREIGN KEY (session_item_id, learner_id)
    REFERENCES practice_session_items (id, learner_id) ON DELETE CASCADE,
  FOREIGN KEY (expression_id, learner_id)
    REFERENCES word_progress (expression_id, learner_id) ON DELETE CASCADE
) STRICT;
