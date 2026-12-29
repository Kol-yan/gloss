PRAGMA foreign_keys=OFF;
BEGIN TRANSACTION;
CREATE TABLE schema_migrations (
       name       TEXT PRIMARY KEY,
       applied_at TEXT NOT NULL
     ) STRICT;
INSERT INTO schema_migrations VALUES('0001_init.sql','2026-12-29T20:57:27.526Z');
INSERT INTO schema_migrations VALUES('0002_practice.sql','2026-12-29T20:57:27.527Z');
INSERT INTO schema_migrations VALUES('0003_stale_work.sql','2026-12-29T20:57:27.527Z');
INSERT INTO schema_migrations VALUES('0004_task_generation_claims.sql','2026-12-29T20:57:27.527Z');
INSERT INTO schema_migrations VALUES('0005_byok_funding.sql','2026-12-29T20:57:27.527Z');
INSERT INTO schema_migrations VALUES('0006_word_pronunciation.sql','2026-12-29T20:57:27.528Z');
INSERT INTO schema_migrations VALUES('0007_check_run_routing.sql','2026-12-29T20:57:27.528Z');
INSERT INTO schema_migrations VALUES('0008_sentence_detection.sql','2026-12-29T20:57:27.529Z');
INSERT INTO schema_migrations VALUES('0009_writing_evidence.sql','2026-12-29T20:57:27.530Z');
INSERT INTO schema_migrations VALUES('0010_word_engine.sql','2026-12-29T20:57:27.530Z');
INSERT INTO schema_migrations VALUES('0011_word_real_use.sql','2026-12-29T20:57:27.531Z');
INSERT INTO schema_migrations VALUES('0012_onboarding_level.sql','2026-12-29T20:57:27.531Z');
INSERT INTO schema_migrations VALUES('0013_practice_word_progress.sql','2026-12-29T20:57:27.531Z');
INSERT INTO schema_migrations VALUES('0014_practice_exercise_pool.sql','2026-12-29T20:57:27.532Z');
INSERT INTO schema_migrations VALUES('0015_practice_sessions.sql','2026-12-29T20:57:27.532Z');
INSERT INTO schema_migrations VALUES('0016_guest_access.sql','2026-12-29T20:57:27.533Z');
INSERT INTO schema_migrations VALUES('0017_budget_hardening.sql','2026-12-29T20:57:27.534Z');
INSERT INTO schema_migrations VALUES('0018_onboarding_completion.sql','2026-12-29T20:57:27.534Z');
INSERT INTO schema_migrations VALUES('0019_guest_enrollment_source.sql','2026-12-29T20:57:27.534Z');
INSERT INTO schema_migrations VALUES('0020_speech_evidence.sql','2026-12-29T20:57:27.535Z');
INSERT INTO schema_migrations VALUES('0021_practice_pedagogy.sql','2026-12-29T20:57:27.538Z');
INSERT INTO schema_migrations VALUES('0022_practice_output_claims.sql','2026-12-29T20:57:27.538Z');
INSERT INTO schema_migrations VALUES('0023_practice_translations.sql','2026-12-29T20:57:27.539Z');
INSERT INTO schema_migrations VALUES('0024_capture_sentence.sql','2026-12-29T20:57:27.539Z');
INSERT INTO schema_migrations VALUES('0025_words_of_the_day.sql','2026-12-29T20:57:27.539Z');
INSERT INTO schema_migrations VALUES('0026_spoken_word_use.sql','2026-12-29T20:57:27.541Z');
INSERT INTO schema_migrations VALUES('0027_learning_event_journal.sql','2026-12-29T20:57:27.548Z');
INSERT INTO schema_migrations VALUES('0028_model_preferences.sql','2026-12-29T20:57:27.550Z');
INSERT INTO schema_migrations VALUES('0029_provider_keys.sql','2026-12-29T20:57:27.550Z');
INSERT INTO schema_migrations VALUES('0030_local_quota_profile.sql','2026-12-29T20:57:27.552Z');
INSERT INTO schema_migrations VALUES('0031_app_learning_events.sql','2026-12-29T20:57:27.555Z');
INSERT INTO schema_migrations VALUES('0032_learning_journal_per_learner_identity.sql','2026-12-29T20:57:27.557Z');
INSERT INTO schema_migrations VALUES('0033_usage_counter_unpriced_requests.sql','2026-12-29T20:57:27.558Z');
INSERT INTO schema_migrations VALUES('0034_embedded_provider_keys.sql','2026-12-29T20:57:27.560Z');
INSERT INTO schema_migrations VALUES('0035_word_move_undo.sql','2026-12-29T20:57:27.560Z');
INSERT INTO schema_migrations VALUES('0036_grammar_points.sql','2026-12-29T20:57:27.560Z');
INSERT INTO schema_migrations VALUES('0037_model_usage_roles.sql','2026-12-29T20:57:27.561Z');
INSERT INTO schema_migrations VALUES('0038_text_erasure.sql','2026-12-29T20:57:27.564Z');
INSERT INTO schema_migrations VALUES('0039_sentence_results.sql','2026-12-29T20:57:27.567Z');
INSERT INTO schema_migrations VALUES('0040_sentence_key_upgrade.sql','2026-12-29T20:57:27.568Z');
INSERT INTO schema_migrations VALUES('0041_sentence_facts.sql','2026-12-29T20:57:27.568Z');
INSERT INTO schema_migrations VALUES('0042_fix_decisions.sql','2026-12-29T20:57:27.569Z');
INSERT INTO schema_migrations VALUES('0043_practice_exercise_sense_context.sql','2026-12-29T20:57:27.570Z');
INSERT INTO schema_migrations VALUES('0044_practice_quota.sql','2026-12-29T20:57:27.573Z');
INSERT INTO schema_migrations VALUES('0045_check_languages.sql','2026-12-29T20:57:27.573Z');
INSERT INTO schema_migrations VALUES('0046_known_words.sql','2026-12-29T20:57:27.575Z');
INSERT INTO schema_migrations VALUES('0047_dictionary.sql','2026-12-29T20:57:27.575Z');
INSERT INTO schema_migrations VALUES('0048_usage_audio_seconds.sql','2026-12-29T20:57:27.577Z');
INSERT INTO schema_migrations VALUES('0049_past_live_dictation.sql','2026-12-29T20:57:27.577Z');
INSERT INTO schema_migrations VALUES('0050_reservation_outcome.sql','2026-12-29T20:57:27.577Z');
INSERT INTO schema_migrations VALUES('0051_learner_day.sql','2026-12-29T20:57:27.578Z');
INSERT INTO schema_migrations VALUES('0052_private_text.sql','2026-12-29T20:57:27.578Z');
INSERT INTO schema_migrations VALUES('0053_dictation_editing.sql','2026-12-29T20:57:27.579Z');
INSERT INTO schema_migrations VALUES('0054_dictation_history.sql','2026-12-29T20:57:27.579Z');
CREATE TABLE invites (
  token_hash    TEXT PRIMARY KEY,
  label         TEXT NOT NULL,
  quota_profile TEXT NOT NULL CHECK (quota_profile IN ('pilot', 'judge', 'owner')),
  max_uses      INTEGER NOT NULL CHECK (max_uses >= 1),
  -- The upper bound makes a double-spent invite a constraint failure.
  uses          INTEGER NOT NULL DEFAULT 0 CHECK (uses >= 0 AND uses <= max_uses),
  expires_at    TEXT,
  created_at    TEXT NOT NULL
) STRICT;
INSERT INTO invites VALUES('bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb','Made-up invite','pilot',1,1,NULL,'2026-11-01T10:00:00.000Z');
CREATE TABLE sessions (
  token_hash TEXT PRIMARY KEY,
  learner_id TEXT NOT NULL REFERENCES learners (id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
) STRICT;
INSERT INTO sessions VALUES('22051ad234f3b86e4c727e4cb9f0aa311def491ec806e29e5065d0c0f7ef5864','5ee88bc4-ccf7-431e-945c-8cc72078d697','2026-11-01T10:00:00.000Z','2027-11-01T10:00:00.000Z');
CREATE TABLE settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
) STRICT;
INSERT INTO settings VALUES('learning_device_id','ccd51e73a40b5109ed8956053dc3617b');
INSERT INTO settings VALUES('learning_event_sequence','0');
INSERT INTO settings VALUES('embedded_local_learner_id','5ee88bc4-ccf7-431e-945c-8cc72078d697');
CREATE TABLE check_runs (
  id          TEXT PRIMARY KEY,
  learner_id  TEXT NOT NULL REFERENCES learners (id) ON DELETE CASCADE,
  -- Client idempotency key: a retry with the same id reuses this row.
  request_id  TEXT NOT NULL,
  text_hash   TEXT NOT NULL,
  text_length INTEGER NOT NULL CHECK (text_length >= 0),
  provider    TEXT NOT NULL,
  model       TEXT NOT NULL,
  status      TEXT NOT NULL,
  latency_ms  INTEGER CHECK (latency_ms IS NULL OR latency_ms >= 0),
  created_at  TEXT NOT NULL, serving_provider TEXT, settled_cost_micros INTEGER
  CHECK (settled_cost_micros IS NULL OR settled_cost_micros >= 0), purpose TEXT NOT NULL DEFAULT 'proofread'
  CHECK (purpose IN ('proofread', 'learning')), client TEXT
  CHECK (client IS NULL OR client IN ('desktop', 'extension', 'web')), cached_tokens INTEGER
  CHECK (cached_tokens IS NULL OR cached_tokens >= 0), text_epoch INTEGER NOT NULL DEFAULT 0
  CHECK (text_epoch >= 0), cached_sentences INTEGER NOT NULL DEFAULT 0 CHECK (cached_sentences >= 0), sent_sentences INTEGER NOT NULL DEFAULT 0 CHECK (sent_sentences >= 0),
  UNIQUE (learner_id, request_id),
  -- Parent key for the composite foreign key in suggestions.
  UNIQUE (id, learner_id)
) STRICT;
INSERT INTO check_runs VALUES('c1','5ee88bc4-ccf7-431e-945c-8cc72078d697','r1','made-up-hash',9,'custom','house-model','ok',NULL,'2026-11-02T10:00:00.000Z',NULL,NULL,'proofread',NULL,NULL,0,0,0);
CREATE TABLE suggestions (
  id            TEXT PRIMARY KEY,
  check_run_id  TEXT NOT NULL,
  learner_id    TEXT NOT NULL REFERENCES learners (id) ON DELETE CASCADE,
  "start"       INTEGER NOT NULL CHECK ("start" >= 0),
  "end"         INTEGER NOT NULL,
  original      TEXT NOT NULL,
  replacement   TEXT NOT NULL,
  category      TEXT NOT NULL CHECK (category IN ('error', 'style', 'expression')),
  reason        TEXT NOT NULL,
  meaning_change INTEGER NOT NULL DEFAULT 0 CHECK (meaning_change IN (0, 1)),
  status        TEXT NOT NULL DEFAULT 'pending'
                CHECK (status IN ('pending', 'accepted', 'rejected', 'stale')),
  decided_at    TEXT, meaning TEXT, ipa TEXT
  CHECK (ipa IS NULL OR (length(ipa) BETWEEN 3 AND 98 AND substr(ipa, 1, 1) = '/' AND substr(ipa, -1, 1) = '/')),
  CHECK ("end" >= "start"),
  -- A suggestion always belongs to the same learner as its check run.
  FOREIGN KEY (check_run_id, learner_id)
    REFERENCES check_runs (id, learner_id) ON DELETE CASCADE
) STRICT;
INSERT INTO suggestions VALUES('s-w1','c1','5ee88bc4-ccf7-431e-945c-8cc72078d697',0,4,'talk','break the ice','expression','More natural.',0,'accepted',NULL,'start a friendly talk',NULL);
INSERT INTO suggestions VALUES('s-w2','c1','5ee88bc4-ccf7-431e-945c-8cc72078d697',0,4,'talk','by and large','expression','More natural.',0,'accepted',NULL,'in general',NULL);
INSERT INTO suggestions VALUES('s-w3','c1','5ee88bc4-ccf7-431e-945c-8cc72078d697',0,4,'talk','touch base','expression','More natural.',0,'accepted',NULL,'talk briefly',NULL);
CREATE TABLE expressions (
  id               TEXT PRIMARY KEY,
  learner_id       TEXT NOT NULL REFERENCES learners (id) ON DELETE CASCADE,
  suggestion_id    TEXT NOT NULL,
  text             TEXT NOT NULL,
  meaning          TEXT NOT NULL,
  familiarity      TEXT NOT NULL CHECK (familiarity IN ('new', 'known_unused', 'used')),
  -- NULL until the first evaluated attempt schedules the next practice.
  next_practice_at TEXT,
  created_at       TEXT NOT NULL, ipa TEXT
  CHECK (ipa IS NULL OR (length(ipa) BETWEEN 3 AND 98 AND substr(ipa, 1, 1) = '/' AND substr(ipa, -1, 1) = '/')), source_sentence TEXT
  CHECK (source_sentence IS NULL OR length(source_sentence) <= 200),
  -- One expression per suggestion: creating it again is a no-op.
  UNIQUE (learner_id, suggestion_id),
  UNIQUE (id, learner_id),
  -- No cascade from suggestions: purging old check runs must not silently
  -- erase what the learner chose to practise.
  FOREIGN KEY (suggestion_id, learner_id) REFERENCES suggestions (id, learner_id)
) STRICT;
INSERT INTO expressions VALUES('w1','5ee88bc4-ccf7-431e-945c-8cc72078d697','s-w1','break the ice','start a friendly talk','new',NULL,'2026-11-02T10:00:00.000Z',NULL,NULL);
INSERT INTO expressions VALUES('w2','5ee88bc4-ccf7-431e-945c-8cc72078d697','s-w2','by and large','in general','new',NULL,'2026-11-02T10:00:00.000Z',NULL,NULL);
INSERT INTO expressions VALUES('w3','5ee88bc4-ccf7-431e-945c-8cc72078d697','s-w3','touch base','talk briefly','new',NULL,'2026-11-02T10:00:00.000Z',NULL,NULL);
CREATE TABLE practice_tasks (
  id            TEXT PRIMARY KEY,
  learner_id    TEXT NOT NULL REFERENCES learners (id) ON DELETE CASCADE,
  expression_id TEXT NOT NULL,
  kind          TEXT NOT NULL CHECK (kind IN ('written', 'voice')),
  cue           TEXT NOT NULL CHECK (cue IN ('shown', 'hidden')),
  situation     TEXT NOT NULL,
  hint          TEXT NOT NULL,
  -- Client idempotency key: a retry returns the stored task.
  request_id    TEXT NOT NULL,
  -- The model that wrote the situation, or 'template' for the fallback.
  model         TEXT NOT NULL,
  created_at    TEXT NOT NULL,
  UNIQUE (learner_id, request_id),
  UNIQUE (id, learner_id),
  FOREIGN KEY (expression_id, learner_id)
    REFERENCES expressions (id, learner_id) ON DELETE CASCADE
) STRICT;
INSERT INTO practice_tasks VALUES('task-1','5ee88bc4-ccf7-431e-945c-8cc72078d697','w1','voice','hidden','You meet a new team.','break the ...','task-request-1','house-model','2026-11-04T10:00:00.000Z');
CREATE TABLE attempts (
  id                  TEXT PRIMARY KEY,
  learner_id          TEXT NOT NULL REFERENCES learners (id) ON DELETE CASCADE,
  task_id             TEXT NOT NULL,
  -- Set on a retry of an evaluated attempt; NULL for a task's first attempt.
  previous_attempt_id TEXT,
  status              TEXT NOT NULL DEFAULT 'issued'
                      CHECK (status IN ('issued', 'transcribed', 'evaluating', 'evaluated', 'failed')),
  answer              TEXT,
  answer_hash         TEXT,
  -- Voice attempts: what speech-to-text heard, before the learner confirmed it.
  raw_transcript      TEXT,
  audio_seconds       REAL CHECK (audio_seconds IS NULL OR audio_seconds >= 0),
  transcript_edited   INTEGER NOT NULL DEFAULT 0 CHECK (transcript_edited IN (0, 1)),
  hint_used           INTEGER NOT NULL DEFAULT 0 CHECK (hint_used IN (0, 1)),
  created_at          TEXT NOT NULL,
  evaluated_at        TEXT, evaluating_since TEXT,
  UNIQUE (id, learner_id),
  FOREIGN KEY (task_id, learner_id)
    REFERENCES practice_tasks (id, learner_id) ON DELETE CASCADE,
  FOREIGN KEY (previous_attempt_id, learner_id)
    REFERENCES attempts (id, learner_id) ON DELETE CASCADE
) STRICT;
INSERT INTO attempts VALUES('attempt-1','5ee88bc4-ccf7-431e-945c-8cc72078d697','task-1',NULL,'evaluated','I told a joke to break the ice.',NULL,'I told a joke to break the ice',3.5,0,0,'2026-11-04T10:00:00.000Z','2026-11-04T10:00:00.000Z',NULL);
CREATE TABLE evaluations (
  attempt_id      TEXT PRIMARY KEY,
  learner_id      TEXT NOT NULL REFERENCES learners (id) ON DELETE CASCADE,
  verdict         TEXT NOT NULL CHECK (verdict IN ('used_well', 'almost', 'not_yet')),
  task_completed  INTEGER NOT NULL CHECK (task_completed IN (0, 1)),
  target_used     INTEGER NOT NULL CHECK (target_used IN (0, 1)),
  meaning_correct INTEGER NOT NULL CHECK (meaning_correct IN (0, 1)),
  form_correct    INTEGER NOT NULL CHECK (form_correct IN (0, 1)),
  message         TEXT NOT NULL,
  correction      TEXT,
  model           TEXT NOT NULL,
  rubric_version  INTEGER NOT NULL,
  created_at      TEXT NOT NULL,
  FOREIGN KEY (attempt_id, learner_id)
    REFERENCES attempts (id, learner_id) ON DELETE CASCADE
) STRICT;
INSERT INTO evaluations VALUES('attempt-1','5ee88bc4-ccf7-431e-945c-8cc72078d697','used_well',1,1,1,1,'Clear and natural.',NULL,'house-model',1,'2026-11-04T10:00:00.000Z');
CREATE TABLE practice_task_requests (
  learner_id    TEXT NOT NULL REFERENCES learners (id) ON DELETE CASCADE,
  request_id    TEXT NOT NULL,
  expression_id TEXT NOT NULL,
  kind          TEXT NOT NULL CHECK (kind IN ('written', 'voice')),
  generation_id TEXT NOT NULL,
  status        TEXT NOT NULL CHECK (status IN ('pending', 'failed', 'completed')),
  started_at    TEXT NOT NULL,
  PRIMARY KEY (learner_id, request_id),
  FOREIGN KEY (expression_id, learner_id)
    REFERENCES expressions (id, learner_id) ON DELETE CASCADE
) STRICT;
CREATE TABLE detect_runs (
  id                  TEXT PRIMARY KEY,
  learner_id          TEXT NOT NULL REFERENCES learners (id) ON DELETE CASCADE,
  request_id          TEXT NOT NULL,
  fingerprint         TEXT NOT NULL,
  provider            TEXT NOT NULL,
  model               TEXT NOT NULL,
  status              TEXT NOT NULL CHECK (status IN ('pending', 'ok', 'failed', 'unknown')),
  serving_provider    TEXT,
  latency_ms          INTEGER CHECK (latency_ms IS NULL OR latency_ms >= 0),
  settled_cost_micros INTEGER CHECK (settled_cost_micros IS NULL OR settled_cost_micros >= 0),
  response_json       TEXT,
  created_at          TEXT NOT NULL, text_epoch INTEGER NOT NULL DEFAULT 0
  CHECK (text_epoch >= 0), cached_sentences INTEGER NOT NULL DEFAULT 0 CHECK (cached_sentences >= 0), sent_sentences INTEGER NOT NULL DEFAULT 0 CHECK (sent_sentences >= 0),
  UNIQUE (learner_id, request_id),
  CHECK ((status = 'ok') = (response_json IS NOT NULL))
) STRICT;
INSERT INTO detect_runs VALUES('d1','5ee88bc4-ccf7-431e-945c-8cc72078d697','detect-request-1','made-up-fingerprint','custom','house-model','ok',NULL,NULL,NULL,'{}','2026-11-03T10:00:00.000Z',0,0,0);
CREATE TABLE word_progress (
  expression_id        TEXT PRIMARY KEY,
  learner_id           TEXT NOT NULL REFERENCES learners (id) ON DELETE CASCADE,
  text                 TEXT NOT NULL,
  normalized           TEXT NOT NULL,
  source               TEXT NOT NULL
                       CHECK (source IN ('saved', 'starter', 'word_check', 'added')),
  status               TEXT NOT NULL CHECK (status IN ('learning', 'ready', 'active', 'hidden')),
  -- Curated band for a starter entry; for other words the documented estimate.
  -- NULL while a stored band is unknown; the engine then estimates.
  band                 TEXT CHECK (band IS NULL OR band IN ('core', 'common', 'uncommon', 'rare')),
  -- Ladder position: 1 recognise, 2 choose by meaning, 3 fill the gap,
  -- 4 recall from memory, 5 use it in a situation, 6 said aloud.
  rung                 INTEGER NOT NULL DEFAULT 1 CHECK (rung BETWEEN 1 AND 6),
  -- Successful productive answers (rung 2 and above) while the word is known.
  productive_answers   INTEGER NOT NULL DEFAULT 0 CHECK (productive_answers >= 0),
  -- Unassisted uses recorded from the learner's own writing.
  real_use_count       INTEGER NOT NULL DEFAULT 0 CHECK (real_use_count >= 0),
  -- Errors since the last correct answer; two in a row move the word down.
  consecutive_errors   INTEGER NOT NULL DEFAULT 0 CHECK (consecutive_errors >= 0),
  answers              INTEGER NOT NULL DEFAULT 0 CHECK (answers >= 0),
  correct_answers      INTEGER NOT NULL DEFAULT 0 CHECK (correct_answers >= 0),
  -- Word check "not sure" answers: a word the learner half-knows.
  deep_known           INTEGER NOT NULL DEFAULT 0 CHECK (deep_known >= 0),
  -- "too easy" reactions: a word that is ready early.
  bland                INTEGER NOT NULL DEFAULT 0 CHECK (bland >= 0),
  -- The day a brand-new word was first introduced, for the daily cap.
  introduced_on        TEXT,
  last_practiced_at    TEXT,
  next_at              TEXT,
  created_at           TEXT NOT NULL,
  updated_at           TEXT NOT NULL, real_use_documents INTEGER NOT NULL DEFAULT 0
  CHECK (real_use_documents >= 0), real_use_days INTEGER NOT NULL DEFAULT 0
  CHECK (real_use_days >= 0), real_use_last_at TEXT, word_check_answer TEXT
  CHECK (word_check_answer IS NULL OR word_check_answer IN
         ('use', 'know_unused', 'not_sure', 'new')), level TEXT
  CHECK (level IS NULL OR level IN ('A2', 'B1', 'B2', 'C1')), word_check_entry TEXT, known_since TEXT,
  UNIQUE (learner_id, normalized)
) STRICT;
INSERT INTO word_progress VALUES('w1','5ee88bc4-ccf7-431e-945c-8cc72078d697','break the ice','break the ice','saved','learning',NULL,1,0,0,0,4,0,0,0,NULL,'2026-11-05T10:00:00.000Z','2026-11-08T10:00:00.000Z','2026-11-02T10:00:00.000Z','2026-11-05T10:00:00.000Z',0,0,NULL,NULL,NULL,NULL,NULL);
INSERT INTO word_progress VALUES('w2','5ee88bc4-ccf7-431e-945c-8cc72078d697','by and large','by and large','saved','ready',NULL,1,0,0,0,2,0,0,0,NULL,'2026-11-05T10:00:00.000Z','2026-11-08T10:00:00.000Z','2026-11-02T10:00:00.000Z','2026-11-05T10:00:00.000Z',0,0,NULL,NULL,NULL,NULL,'2026-11-06T10:00:00.000Z');
INSERT INTO word_progress VALUES('w3','5ee88bc4-ccf7-431e-945c-8cc72078d697','touch base','touch base','saved','hidden',NULL,1,0,0,0,0,0,0,0,NULL,'2026-11-05T10:00:00.000Z','2026-11-08T10:00:00.000Z','2026-11-02T10:00:00.000Z','2026-11-05T10:00:00.000Z',0,0,NULL,NULL,NULL,NULL,NULL);
CREATE TABLE word_practice_events (
  id            TEXT PRIMARY KEY,
  learner_id    TEXT NOT NULL REFERENCES learners (id) ON DELETE CASCADE,
  expression_id TEXT NOT NULL,
  rung          INTEGER NOT NULL CHECK (rung BETWEEN 1 AND 6),
  productive    INTEGER NOT NULL CHECK (productive IN (0, 1)),
  correct       INTEGER NOT NULL CHECK (correct IN (0, 1)),
  used_hint     INTEGER NOT NULL CHECK (used_hint IN (0, 1)),
  reaction      TEXT CHECK (reaction IS NULL OR reaction IN
                 ('already_know', 'too_easy', 'not_relevant', 'too_hard')),
  created_at    TEXT NOT NULL, task_type TEXT
  CHECK (task_type IS NULL OR task_type IN ('cloze', 'meaning_recognition', 'definition_match', 'collocation_fill',
    'meaning_to_word', 'define_in_own_words', 'use_in_sentence')), hint_level INTEGER NOT NULL DEFAULT 0 CHECK (hint_level BETWEEN 0 AND 3), response_ms INTEGER CHECK (response_ms IS NULL OR response_ms >= 0), ai_verdict TEXT
  CHECK (ai_verdict IS NULL OR ai_verdict IN ('pass', 'almost', 'fail', 'unavailable')), learning_event_id TEXT NOT NULL DEFAULT '', device_id TEXT NOT NULL DEFAULT '', device_seq INTEGER NOT NULL DEFAULT 0, reaction_event_id TEXT NOT NULL DEFAULT '', reaction_device_id TEXT NOT NULL DEFAULT '', reaction_device_seq INTEGER NOT NULL DEFAULT 0, reaction_created_at TEXT,
  FOREIGN KEY (expression_id, learner_id)
    REFERENCES word_progress (expression_id, learner_id) ON DELETE CASCADE
) STRICT;
INSERT INTO word_practice_events VALUES('p1','5ee88bc4-ccf7-431e-945c-8cc72078d697','w1',2,1,0,0,NULL,'2026-11-05T10:00:00.000Z',NULL,0,NULL,NULL,'1367ff1be804a972220d125e918db078:9','1367ff1be804a972220d125e918db078',9,'','',0,NULL);
INSERT INTO word_practice_events VALUES('p2','5ee88bc4-ccf7-431e-945c-8cc72078d697','w1',2,1,1,1,NULL,'2026-11-05T10:00:00.000Z',NULL,0,NULL,NULL,'1367ff1be804a972220d125e918db078:10','1367ff1be804a972220d125e918db078',10,'','',0,NULL);
INSERT INTO word_practice_events VALUES('p3','5ee88bc4-ccf7-431e-945c-8cc72078d697','w2',2,1,1,0,NULL,'2026-11-05T10:00:00.000Z',NULL,0,NULL,NULL,'1367ff1be804a972220d125e918db078:11','1367ff1be804a972220d125e918db078',11,'','',0,NULL);
CREATE TABLE word_check_entries (
  id            TEXT PRIMARY KEY,
  learner_id    TEXT NOT NULL REFERENCES learners (id) ON DELETE CASCADE,
  -- Starter entry text. Kept as text so a later edit of the curated set does
  -- not orphan an answer already given.
  text          TEXT NOT NULL,
  level         TEXT NOT NULL CHECK (level IN ('A2', 'B1', 'B2', 'C1')),
  -- The day this learner was last served the word; decides re-asking order.
  last_shown_on TEXT NOT NULL,
  -- The answer given in this round, NULL until it is answered.
  word_check_answer TEXT
                CHECK (word_check_answer IS NULL OR word_check_answer IN
                       ('use', 'know_unused', 'not_sure', 'new')),
  created_at    TEXT NOT NULL,
  UNIQUE (learner_id, id)
) STRICT;
CREATE TABLE practice_word_progress (
  learner_id           TEXT NOT NULL REFERENCES learners (id) ON DELETE CASCADE,
  expression_id        TEXT NOT NULL,
  status               TEXT NOT NULL CHECK (status IN ('learning', 'ready', 'active', 'hidden')),
  next_rung            INTEGER NOT NULL CHECK (next_rung BETWEEN 1 AND 4),
  productive_successes INTEGER NOT NULL DEFAULT 0 CHECK (productive_successes >= 0),
  wrong_streak         INTEGER NOT NULL DEFAULT 0 CHECK (wrong_streak BETWEEN 0 AND 1),
  last_reaction        TEXT CHECK (last_reaction IS NULL OR last_reaction IN ('already_know', 'too_easy', 'not_relevant', 'too_hard')),
  updated_at           TEXT NOT NULL,
  PRIMARY KEY (learner_id, expression_id),
  FOREIGN KEY (expression_id, learner_id)
    REFERENCES expressions (id, learner_id) ON DELETE CASCADE
) STRICT;
CREATE TABLE practice_exercise_pool (
  id            TEXT PRIMARY KEY,
  learner_id    TEXT NOT NULL REFERENCES learners (id) ON DELETE CASCADE,
  expression_id TEXT NOT NULL,
  rung          INTEGER NOT NULL CHECK (rung BETWEEN 1 AND 4),
  sentence      TEXT NOT NULL,
  sentence_hash TEXT NOT NULL,
  prompt        TEXT NOT NULL,
  options_json  TEXT,
  answer        TEXT NOT NULL,
  hint          TEXT NOT NULL,
  example       TEXT NOT NULL,
  created_at    TEXT NOT NULL, sense_context TEXT,
  UNIQUE (learner_id, expression_id, sentence_hash),
  FOREIGN KEY (expression_id, learner_id)
    REFERENCES word_progress (expression_id, learner_id) ON DELETE CASCADE
) STRICT;
CREATE TABLE practice_exercise_history (
  id            TEXT PRIMARY KEY,
  learner_id    TEXT NOT NULL REFERENCES learners (id) ON DELETE CASCADE,
  expression_id TEXT NOT NULL,
  rung          INTEGER NOT NULL CHECK (rung BETWEEN 1 AND 4),
  sentence_hash TEXT NOT NULL,
  sentence      TEXT NOT NULL,
  used_at       TEXT NOT NULL,
  FOREIGN KEY (expression_id, learner_id)
    REFERENCES word_progress (expression_id, learner_id) ON DELETE CASCADE
) STRICT;
CREATE TABLE practice_exercise_generation_leases (
  learner_id    TEXT NOT NULL REFERENCES learners (id) ON DELETE CASCADE,
  expression_id TEXT NOT NULL,
  generation_id TEXT NOT NULL,
  started_at    TEXT NOT NULL,
  PRIMARY KEY (learner_id, expression_id),
  FOREIGN KEY (expression_id, learner_id)
    REFERENCES word_progress (expression_id, learner_id) ON DELETE CASCADE
) STRICT;
CREATE TABLE practice_sessions (
  id          TEXT PRIMARY KEY,
  learner_id  TEXT NOT NULL REFERENCES learners (id) ON DELETE CASCADE,
  request_id  TEXT NOT NULL,
  status      TEXT NOT NULL CHECK (status IN ('preparing', 'ready', 'failed', 'finished', 'empty')),
  requested_size INTEGER NOT NULL CHECK (requested_size BETWEEN 1 AND 8),
  total       INTEGER NOT NULL CHECK (total BETWEEN 0 AND 8),
  created_at  TEXT NOT NULL,
  started_at  TEXT,
  finished_at TEXT,
  summary_json TEXT,
  UNIQUE (learner_id, request_id),
  UNIQUE (id, learner_id)
) STRICT;
INSERT INTO practice_sessions VALUES('round-1','5ee88bc4-ccf7-431e-945c-8cc72078d697','round-request-1','finished',3,3,'2026-11-05T10:00:00.000Z',NULL,NULL,NULL);
CREATE TABLE practice_session_items (
  id                TEXT PRIMARY KEY,
  learner_id        TEXT NOT NULL REFERENCES learners (id) ON DELETE CASCADE,
  session_id        TEXT NOT NULL,
  ordinal           INTEGER NOT NULL CHECK (ordinal BETWEEN 0 AND 7),
  expression_id     TEXT NOT NULL,
  word_text         TEXT NOT NULL,
  meaning           TEXT NOT NULL,
  ipa               TEXT,
  slot              TEXT NOT NULL CHECK (slot IN ('activate', 'learn', 'keep')),
  word_status       TEXT NOT NULL CHECK (word_status IN ('learning', 'ready', 'active', 'hidden')),
  start_rung        INTEGER NOT NULL CHECK (start_rung BETWEEN 1 AND 6),
  frequency         TEXT NOT NULL CHECK (frequency IN ('core', 'common', 'uncommon', 'rare')),
  why               TEXT NOT NULL,
  status            TEXT NOT NULL CHECK (status IN ('pending', 'generating', 'ready', 'issued', 'answered', 'failed')),
  generation_id     TEXT,
  generation_started_at TEXT,
  exercise_json     TEXT,
  issued_at         TEXT,
  hint_used         INTEGER NOT NULL DEFAULT 0 CHECK (hint_used IN (0, 1)),
  submitted_answer  TEXT,
  answer_hash       TEXT,
  answer_correct    INTEGER CHECK (answer_correct IS NULL OR answer_correct IN (0, 1)),
  dont_know         INTEGER NOT NULL DEFAULT 0 CHECK (dont_know IN (0, 1)),
  answer_json       TEXT,
  reaction          TEXT CHECK (reaction IS NULL OR reaction IN ('already_know', 'too_easy', 'not_relevant', 'too_hard')),
  answered_at       TEXT, task_type TEXT NOT NULL DEFAULT 'meaning_recognition'
  CHECK (task_type IN ('cloze', 'meaning_recognition', 'definition_match', 'collocation_fill',
    'meaning_to_word', 'define_in_own_words', 'use_in_sentence')), hint_level INTEGER NOT NULL DEFAULT 0 CHECK (hint_level BETWEEN 0 AND 3), familiarity_rating TEXT
  CHECK (familiarity_rating IS NULL OR familiarity_rating IN
    ('unknown', 'seen_in_context', 'know_not_using', 'actively_using')), response_ms INTEGER CHECK (response_ms IS NULL OR response_ms >= 0), output_evaluation_json TEXT,
  UNIQUE (session_id, ordinal),
  UNIQUE (id, learner_id),
  FOREIGN KEY (session_id, learner_id)
    REFERENCES practice_sessions (id, learner_id) ON DELETE CASCADE,
  FOREIGN KEY (expression_id, learner_id)
    REFERENCES word_progress (expression_id, learner_id) ON DELETE CASCADE
) STRICT;
CREATE TABLE guest_enrollments (
  id         TEXT PRIMARY KEY,
  ip_hash    TEXT NOT NULL,
  created_at TEXT NOT NULL
, source TEXT NOT NULL DEFAULT 'web'
  CHECK (source IN ('web', 'desktop'))) STRICT;
CREATE TABLE invite_redemptions (
  token_hash  TEXT NOT NULL REFERENCES invites (token_hash) ON DELETE CASCADE,
  learner_id  TEXT NOT NULL REFERENCES learners (id) ON DELETE CASCADE,
  redeemed_at TEXT NOT NULL,
  PRIMARY KEY (token_hash, learner_id)
) STRICT;
INSERT INTO invite_redemptions VALUES('bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb','5ee88bc4-ccf7-431e-945c-8cc72078d697','2026-11-01T10:00:00.000Z');
CREATE TABLE budget_dispatches (
  reservation_id TEXT PRIMARY KEY REFERENCES usage_reservations(id),
  dispatched_at TEXT NOT NULL
, provider_connection TEXT, fallback_eligible_at TEXT, fallback_dispatched_at TEXT, fallback_connection TEXT) STRICT;
CREATE TABLE IF NOT EXISTS "evidence_events" (
  id TEXT PRIMARY KEY,
  learner_id TEXT NOT NULL REFERENCES learners (id) ON DELETE CASCADE,
  expression_id TEXT NOT NULL,
  attempt_id TEXT,
  kind TEXT NOT NULL CHECK (kind IN ('assisted_use', 'written_attempt', 'spoken_attempt', 'independent_writing', 'independent_speaking')),
  verdict TEXT CHECK (verdict IS NULL OR verdict IN ('used_well', 'almost', 'not_yet')),
  cue TEXT CHECK (cue IS NULL OR cue IN ('shown', 'hidden')),
  hint_used INTEGER NOT NULL DEFAULT 0 CHECK (hint_used IN (0, 1)),
  transcript_edited INTEGER NOT NULL DEFAULT 0 CHECK (transcript_edited IN (0, 1)),
  created_at TEXT NOT NULL,
  document_id TEXT, learning_event_id TEXT NOT NULL DEFAULT '', device_id TEXT NOT NULL DEFAULT '', device_seq INTEGER NOT NULL DEFAULT 0, program_kind TEXT
  CHECK (program_kind IS NULL OR program_kind IN ('browser', 'mail', 'chat', 'documents', 'other')),
  FOREIGN KEY (expression_id, learner_id) REFERENCES expressions (id, learner_id) ON DELETE CASCADE,
  FOREIGN KEY (attempt_id, learner_id) REFERENCES attempts (id, learner_id) ON DELETE CASCADE,
  CHECK (kind NOT IN ('independent_writing', 'independent_speaking')
         OR (attempt_id IS NULL AND verdict IS NULL AND cue IS NULL AND document_id IS NOT NULL))
) STRICT;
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
INSERT INTO practice_word_familiarity VALUES('5ee88bc4-ccf7-431e-945c-8cc72078d697','w2','actively_using','2026-11-02T10:00:00.000Z','2026-11-06T10:00:00.000Z');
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
CREATE TABLE practice_translations (
  cache_key     TEXT PRIMARY KEY CHECK (length(cache_key) = 64),
  status        TEXT NOT NULL CHECK (status IN ('pending', 'ready', 'unavailable')),
  translation   TEXT,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  CHECK ((status = 'ready') = (translation IS NOT NULL)),
  CHECK (translation IS NULL OR (length(trim(translation)) BETWEEN 1 AND 120))
) STRICT;
CREATE TABLE daily_word_days (
  learner_id TEXT NOT NULL REFERENCES learners (id) ON DELETE CASCADE,
  day        TEXT NOT NULL CHECK (length(day) = 10),
  created_at TEXT NOT NULL,
  PRIMARY KEY (learner_id, day)
) STRICT;
CREATE TABLE daily_words (
  learner_id TEXT NOT NULL REFERENCES learners (id) ON DELETE CASCADE,
  day        TEXT NOT NULL CHECK (length(day) = 10),
  word_id    TEXT NOT NULL,
  position   INTEGER NOT NULL CHECK (position BETWEEN 1 AND 10),
  reason     TEXT NOT NULL CHECK (length(reason) BETWEEN 1 AND 250),
  created_at TEXT NOT NULL, learning_event_id TEXT NOT NULL DEFAULT '', device_id TEXT NOT NULL DEFAULT '', device_seq INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (learner_id, day, word_id),
  UNIQUE (learner_id, day, position),
  FOREIGN KEY (word_id, learner_id) REFERENCES word_progress (expression_id, learner_id) ON DELETE CASCADE
) STRICT;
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
INSERT INTO learning_events VALUES('1367ff1be804a972220d125e918db078:1','5ee88bc4-ccf7-431e-945c-8cc72078d697','1367ff1be804a972220d125e918db078',1,'level_selected','2026-11-01T10:00:00.000Z',NULL,'{"level":"B2"}',0);
INSERT INTO learning_events VALUES('1367ff1be804a972220d125e918db078:2','5ee88bc4-ccf7-431e-945c-8cc72078d697','1367ff1be804a972220d125e918db078',2,'word_added','2026-11-02T10:00:00.000Z','w1','{"expressionId":"w1","familiarity":"new"}',0);
INSERT INTO learning_events VALUES('1367ff1be804a972220d125e918db078:3','5ee88bc4-ccf7-431e-945c-8cc72078d697','1367ff1be804a972220d125e918db078',3,'word_state_seed','2026-11-02T10:00:00.000Z','w1','{"source":"saved","status":"learning","band":null,"rung":1,"productiveAnswers":0,"realUseCount":0,"realUseDocuments":0,"realUseDays":0,"realUseLastAt":null,"consecutiveErrors":0,"answers":4,"correctAnswers":0,"deepKnown":0,"bland":0,"introducedOn":null,"lastPracticedAt":"2026-11-05T10:00:00.000Z","nextAt":"2026-11-08T10:00:00.000Z","wordCheckAnswer":null,"level":null,"createdAt":"2026-11-02T10:00:00.000Z","updatedAt":"2026-11-05T10:00:00.000Z"}',1);
INSERT INTO learning_events VALUES('1367ff1be804a972220d125e918db078:4','5ee88bc4-ccf7-431e-945c-8cc72078d697','1367ff1be804a972220d125e918db078',4,'word_added','2026-11-02T10:00:00.000Z','w2','{"expressionId":"w2","familiarity":"new"}',0);
INSERT INTO learning_events VALUES('1367ff1be804a972220d125e918db078:5','5ee88bc4-ccf7-431e-945c-8cc72078d697','1367ff1be804a972220d125e918db078',5,'word_state_seed','2026-11-02T10:00:00.000Z','w2','{"source":"saved","status":"learning","band":null,"rung":1,"productiveAnswers":0,"realUseCount":0,"realUseDocuments":0,"realUseDays":0,"realUseLastAt":null,"consecutiveErrors":0,"answers":2,"correctAnswers":0,"deepKnown":0,"bland":0,"introducedOn":null,"lastPracticedAt":"2026-11-05T10:00:00.000Z","nextAt":"2026-11-08T10:00:00.000Z","wordCheckAnswer":null,"level":null,"createdAt":"2026-11-02T10:00:00.000Z","updatedAt":"2026-11-05T10:00:00.000Z"}',1);
INSERT INTO learning_events VALUES('1367ff1be804a972220d125e918db078:6','5ee88bc4-ccf7-431e-945c-8cc72078d697','1367ff1be804a972220d125e918db078',6,'word_added','2026-11-02T10:00:00.000Z','w3','{"expressionId":"w3","familiarity":"new"}',0);
INSERT INTO learning_events VALUES('1367ff1be804a972220d125e918db078:7','5ee88bc4-ccf7-431e-945c-8cc72078d697','1367ff1be804a972220d125e918db078',7,'word_state_seed','2026-11-02T10:00:00.000Z','w3','{"source":"saved","status":"hidden","band":null,"rung":1,"productiveAnswers":0,"realUseCount":0,"realUseDocuments":0,"realUseDays":0,"realUseLastAt":null,"consecutiveErrors":0,"answers":0,"correctAnswers":0,"deepKnown":0,"bland":0,"introducedOn":null,"lastPracticedAt":"2026-11-05T10:00:00.000Z","nextAt":"2026-11-08T10:00:00.000Z","wordCheckAnswer":null,"level":null,"createdAt":"2026-11-02T10:00:00.000Z","updatedAt":"2026-11-05T10:00:00.000Z"}',1);
INSERT INTO learning_events VALUES('1367ff1be804a972220d125e918db078:8','5ee88bc4-ccf7-431e-945c-8cc72078d697','1367ff1be804a972220d125e918db078',8,'practice_familiarity','2026-11-06T10:00:00.000Z','w2','{"rating":"actively_using"}',0);
INSERT INTO learning_events VALUES('1367ff1be804a972220d125e918db078:9','5ee88bc4-ccf7-431e-945c-8cc72078d697','1367ff1be804a972220d125e918db078',9,'practice_answer','2026-11-05T10:00:00.000Z','w1','{"sourceEventId":"p1","rung":2,"productive":1,"correct":0,"usedHint":0,"taskType":null,"hintLevel":0,"responseMs":null,"aiVerdict":null}',1);
INSERT INTO learning_events VALUES('1367ff1be804a972220d125e918db078:10','5ee88bc4-ccf7-431e-945c-8cc72078d697','1367ff1be804a972220d125e918db078',10,'practice_answer','2026-11-05T10:00:00.000Z','w1','{"sourceEventId":"p2","rung":2,"productive":1,"correct":1,"usedHint":1,"taskType":null,"hintLevel":0,"responseMs":null,"aiVerdict":null}',1);
INSERT INTO learning_events VALUES('1367ff1be804a972220d125e918db078:11','5ee88bc4-ccf7-431e-945c-8cc72078d697','1367ff1be804a972220d125e918db078',11,'practice_answer','2026-11-05T10:00:00.000Z','w2','{"sourceEventId":"p3","rung":2,"productive":1,"correct":1,"usedHint":0,"taskType":null,"hintLevel":0,"responseMs":null,"aiVerdict":null}',1);
CREATE TABLE learning_word_identity (
  learner_id TEXT NOT NULL REFERENCES learners (id) ON DELETE CASCADE,
  word_id    TEXT NOT NULL,
  text       TEXT NOT NULL,
  normalized TEXT NOT NULL,
  PRIMARY KEY (learner_id, word_id)
) STRICT;
INSERT INTO learning_word_identity VALUES('5ee88bc4-ccf7-431e-945c-8cc72078d697','w1','break the ice','break the ice');
INSERT INTO learning_word_identity VALUES('5ee88bc4-ccf7-431e-945c-8cc72078d697','w2','by and large','by and large');
INSERT INTO learning_word_identity VALUES('5ee88bc4-ccf7-431e-945c-8cc72078d697','w3','touch base','touch base');
CREATE TABLE learner_model_preferences (
  learner_id TEXT PRIMARY KEY REFERENCES learners (id) ON DELETE CASCADE,
  preferences_json TEXT NOT NULL CHECK (json_valid(preferences_json)),
  updated_at TEXT NOT NULL
, cache_revision INTEGER NOT NULL DEFAULT 0) STRICT;
INSERT INTO learner_model_preferences VALUES('5ee88bc4-ccf7-431e-945c-8cc72078d697','{"tasks":{"dictation":{"primary":{"provider":"openrouter","model":"meta/muse-voice-transcribe-1.0"}},"writing":{"primary":{"provider":"custom","model":"house-model"},"fallback":{"provider":"openrouter","model":"openai/gpt-oss-120b"}},"practice":{"primary":{"provider":"openrouter","model":"meta/muse-ember-1.1"},"fallback":{"provider":"openrouter","model":"openai/gpt-oss-120b"}}}}','2026-11-01T10:00:00.000Z',0);
CREATE TABLE model_usage_daily (
  learner_id       TEXT NOT NULL REFERENCES learners (id) ON DELETE CASCADE,
  day              TEXT NOT NULL CHECK (day GLOB '????-??-??'),
  provider         TEXT NOT NULL,
  task             TEXT NOT NULL CHECK (task IN ('dictation', 'writing', 'practice')),
  requests         INTEGER NOT NULL CHECK (requests >= 0),
  input_tokens     INTEGER NOT NULL CHECK (input_tokens >= 0),
  cache_read_tokens INTEGER NOT NULL CHECK (cache_read_tokens >= 0),
  output_tokens    INTEGER NOT NULL CHECK (output_tokens >= 0),
  audio_seconds    REAL CHECK (audio_seconds IS NULL OR audio_seconds >= 0),
  cost_micros      INTEGER CHECK (cost_micros IS NULL OR cost_micros >= 0),
  price_unknown    INTEGER NOT NULL CHECK (price_unknown IN (0, 1)),
  price_estimated  INTEGER NOT NULL CHECK (price_estimated IN (0, 1)), unpriced_requests INTEGER
  CHECK (unpriced_requests IS NULL OR unpriced_requests >= 0),
  PRIMARY KEY (learner_id, day, provider, task)
) STRICT;
CREATE TABLE IF NOT EXISTS "learners" (
  id            TEXT PRIMARY KEY,
  display_name  TEXT NOT NULL,
  quota_profile TEXT NOT NULL CHECK (quota_profile IN ('guest', 'local', 'pilot', 'judge', 'owner')),
  created_at    TEXT NOT NULL,
  deleted_at    TEXT,
  funding_source TEXT NOT NULL DEFAULT 'hosted'
                  CHECK (funding_source IN ('hosted', 'byok')),
  level         TEXT CHECK (level IS NULL OR level IN ('A2', 'B1', 'B2', 'C1')),
  onboarding_completed_at TEXT,
  translation_language TEXT
, learning_device_id TEXT NOT NULL DEFAULT '', learning_event_sequence INTEGER NOT NULL DEFAULT 0, text_epoch INTEGER NOT NULL DEFAULT 0
  CHECK (text_epoch >= 0), decisions_revision INTEGER NOT NULL DEFAULT 0 CHECK (decisions_revision >= 0), check_languages TEXT NOT NULL DEFAULT '', keep_secrets_from_ai INTEGER NOT NULL DEFAULT 1
  CHECK (keep_secrets_from_ai IN (0, 1)), dictation_editing_json TEXT) STRICT;
INSERT INTO learners VALUES('5ee88bc4-ccf7-431e-945c-8cc72078d697','You','local','2026-11-01T10:00:00.000Z',NULL,'byok','B2','2026-11-01T10:00:00.000Z','de','1367ff1be804a972220d125e918db078',11,0,1,'fr',1,NULL);
CREATE TABLE IF NOT EXISTS "word_use_events" (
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
CREATE TABLE IF NOT EXISTS "learner_provider_keys" (
  learner_id TEXT NOT NULL REFERENCES learners (id) ON DELETE CASCADE,
  provider   TEXT NOT NULL,
  sealed     TEXT,
  label      TEXT,
  address    TEXT,
  models     TEXT,
  added_at   TEXT NOT NULL,
  PRIMARY KEY (learner_id, provider)
) STRICT;
INSERT INTO learner_provider_keys VALUES('5ee88bc4-ccf7-431e-945c-8cc72078d697','custom',NULL,'House','https://models.example/v1','["house-model"]','2026-11-01T10:00:00.000Z');
CREATE TABLE word_move_undo (
  learner_id TEXT NOT NULL REFERENCES learners(id) ON DELETE CASCADE,
  expression_id TEXT NOT NULL,
  moved_to TEXT NOT NULL CHECK (moved_to IN ('learning', 'ready', 'hidden')),
  previous_status TEXT NOT NULL,
  previous_rung INTEGER NOT NULL,
  previous_consecutive_errors INTEGER NOT NULL,
  previous_next_at TEXT,
  moved_at TEXT NOT NULL, previous_known_since TEXT,
  PRIMARY KEY (learner_id, expression_id)
);
CREATE TABLE mistake_events (
  id           TEXT PRIMARY KEY,
  learner_id   TEXT NOT NULL REFERENCES learners (id) ON DELETE CASCADE,
  pattern_key  TEXT NOT NULL,
  -- The suggestion that was accepted: replaying it never counts twice.
  source_ref   TEXT NOT NULL,
  original     TEXT NOT NULL,
  replacement  TEXT NOT NULL,
  reason       TEXT NOT NULL,
  -- The learner's own sentence around the edit, kept only on their device and
  -- cleared after 30 days. `span_start` is the edit's offset inside it.
  context      TEXT,
  span_start   INTEGER,
  created_at   TEXT NOT NULL,
  UNIQUE (learner_id, source_ref)
) STRICT;
INSERT INTO mistake_events VALUES('8c1a20c2-ee2e-4e3c-9d88-00ac816909bc','5ee88bc4-ccf7-431e-945c-8cc72078d697','goed>went','m3','goed','went','Use the past tense.','Yesterday I goed home.',12,'2026-11-03T10:00:00.000Z');
INSERT INTO mistake_events VALUES('bf5dd3b4-e92c-4f54-9c34-40bd80d0016b','5ee88bc4-ccf7-431e-945c-8cc72078d697','goed>went','m4','goed','went','Use the past tense.','Yesterday I goed home.',12,'2026-11-04T10:00:00.000Z');
INSERT INTO mistake_events VALUES('635a38bb-08fd-4bfa-a314-851fda4d9131','5ee88bc4-ccf7-431e-945c-8cc72078d697','goed>went','m5','goed','went','Use the past tense.','Yesterday I goed home.',12,'2026-11-05T10:00:00.000Z');
CREATE TABLE grammar_points (
  id            TEXT PRIMARY KEY,
  learner_id    TEXT NOT NULL REFERENCES learners (id) ON DELETE CASCADE,
  pattern_key   TEXT NOT NULL,
  title         TEXT NOT NULL,
  rule_line     TEXT NOT NULL,
  wrong_phrase  TEXT NOT NULL,
  right_phrase  TEXT NOT NULL,
  -- The latest example from the learner's own writing.
  example_wrong TEXT,
  example_right TEXT,
  example_start INTEGER,
  status        TEXT NOT NULL CHECK (status IN ('learning', 'active', 'hidden')),
  correct_count INTEGER NOT NULL DEFAULT 0 CHECK (correct_count >= 0),
  last_correct_on TEXT,
  last_served_at TEXT,
  hidden_at     TEXT,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  UNIQUE (learner_id, pattern_key),
  UNIQUE (id, learner_id)
) STRICT;
INSERT INTO grammar_points VALUES('fe8dca47-9baf-46a2-8d63-98b730e2d5e9','5ee88bc4-ccf7-431e-945c-8cc72078d697','goed>went','goed → went','Use the past tense.','goed','went','Yesterday I goed home.','Yesterday I went home.',12,'learning',0,NULL,NULL,NULL,'2026-11-05T10:00:00.000Z','2026-11-05T10:00:00.000Z');
CREATE TABLE grammar_rewrite_tasks (
  id           TEXT PRIMARY KEY,
  learner_id   TEXT NOT NULL REFERENCES learners (id) ON DELETE CASCADE,
  point_id     TEXT NOT NULL,
  session_id   TEXT NOT NULL,
  sentence     TEXT NOT NULL,
  wrong_start  INTEGER NOT NULL CHECK (wrong_start >= 0),
  wrong_end    INTEGER NOT NULL CHECK (wrong_end >= wrong_start),
  expected     TEXT NOT NULL,
  status       TEXT NOT NULL CHECK (status IN ('issued', 'answered', 'skipped')),
  correct      INTEGER CHECK (correct IS NULL OR correct IN (0, 1)),
  created_at   TEXT NOT NULL,
  answered_at  TEXT,
  UNIQUE (learner_id, session_id),
  UNIQUE (id, learner_id),
  FOREIGN KEY (point_id, learner_id) REFERENCES grammar_points (id, learner_id) ON DELETE CASCADE,
  FOREIGN KEY (session_id, learner_id) REFERENCES practice_sessions (id, learner_id) ON DELETE CASCADE
) STRICT;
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
  reasoning_tokens   INTEGER NOT NULL CHECK (reasoning_tokens >= 0 AND reasoning_tokens <= output_tokens), audio_seconds REAL NOT NULL DEFAULT 0
  CHECK (audio_seconds >= 0), audio_unknown_requests INTEGER NOT NULL DEFAULT 0
  CHECK (audio_unknown_requests >= 0),
  PRIMARY KEY (learner_id, day, provider, model, task, role)
) STRICT;
CREATE TABLE erase_state (
  k          TEXT PRIMARY KEY,
  op_id      INTEGER,
  value      TEXT,
  claim      TEXT,
  claim_at   TEXT,
  updated_at TEXT NOT NULL
) STRICT;
CREATE TABLE erase_ops (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  kind       TEXT NOT NULL CHECK (kind IN ('forget', 'sweep', 'upgrade')),
  created_at TEXT NOT NULL
) STRICT;
CREATE TABLE erase_requests (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  learner_id   TEXT NOT NULL REFERENCES learners (id) ON DELETE CASCADE,
  op_id        INTEGER NOT NULL REFERENCES erase_ops (id),
  requested_at TEXT NOT NULL,
  completed_at TEXT,
  status       TEXT NOT NULL DEFAULT 'pending'
               CHECK (status IN ('pending', 'done'))
) STRICT;
CREATE TABLE sentence_results (
  id         TEXT PRIMARY KEY,
  learner_id TEXT NOT NULL REFERENCES learners (id) ON DELETE CASCADE,
  ctx        TEXT NOT NULL,
  key_generation TEXT NOT NULL,
  served_model   TEXT NOT NULL,
  bytes          INTEGER NOT NULL CHECK (bytes >= 0),
  created_at TEXT NOT NULL,
  used_at    TEXT NOT NULL,
  nonce      BLOB NOT NULL,
  ciphertext BLOB NOT NULL
, key_version INTEGER NOT NULL DEFAULT 1 CHECK (key_version IN (1, 2))) STRICT;
CREATE TABLE sentence_memory_legacy (
  learner_id TEXT PRIMARY KEY REFERENCES learners (id) ON DELETE CASCADE,
  has_preferences INTEGER NOT NULL CHECK (has_preferences IN (0, 1)),
  preferences_json TEXT,
  cache_revision INTEGER
) STRICT;
CREATE TABLE sentence_facts (
  learner_id TEXT NOT NULL REFERENCES learners (id) ON DELETE CASCADE,
  id         TEXT NOT NULL,
  key_generation TEXT NOT NULL,
  key_version INTEGER NOT NULL CHECK (key_version IN (1, 2)),
  created_at TEXT NOT NULL,
  PRIMARY KEY (learner_id, id)
) STRICT, WITHOUT ROWID;
CREATE TABLE fix_decisions (
  learner_id TEXT NOT NULL REFERENCES learners (id) ON DELETE CASCADE,
  decision_key TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision > 0),
  created_at TEXT NOT NULL,
  key_generation TEXT NOT NULL,
  PRIMARY KEY (learner_id, decision_key),
  UNIQUE (learner_id, revision)
) STRICT, WITHOUT ROWID;
INSERT INTO fix_decisions VALUES('5ee88bc4-ccf7-431e-945c-8cc72078d697','aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',1,'2026-11-06T10:00:00.000Z','7e9c25d3f475f38f472ce37e082937a39e6f01f1dc48be11859dd137949fbc1c');
CREATE TABLE fix_decision_rate (
  learner_id TEXT PRIMARY KEY REFERENCES learners (id) ON DELETE CASCADE,
  accepted_at TEXT NOT NULL
) STRICT, WITHOUT ROWID;
INSERT INTO fix_decision_rate VALUES('5ee88bc4-ccf7-431e-945c-8cc72078d697','[1793959200000]');
CREATE TABLE IF NOT EXISTS "usage_reservations" (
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
                       CHECK (reported_cost_micros IS NULL OR reported_cost_micros > 0), unbilled TEXT
  CHECK (unbilled IS NULL OR unbilled IN ('not_sent', 'refused')),
  UNIQUE (learner_id, kind, request_id),
  CHECK ((status = 'settled') = (actual_cost_micros IS NOT NULL))
) STRICT;
CREATE TABLE dictionary_words (
  learner_id TEXT NOT NULL REFERENCES learners(id) ON DELETE CASCADE,
  word_key TEXT NOT NULL,
  word TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (learner_id, word_key)
) WITHOUT ROWID;
CREATE TABLE learner_days (
  learner_id TEXT PRIMARY KEY REFERENCES learners (id) ON DELETE CASCADE,
  day        TEXT NOT NULL CHECK (day GLOB '????-??-??'),
  started_at TEXT NOT NULL,
  time_zone  TEXT NOT NULL CHECK (length(time_zone) BETWEEN 1 AND 64)
) STRICT;
CREATE TABLE learner_provider_options (
  learner_id TEXT NOT NULL REFERENCES learners (id) ON DELETE CASCADE,
  provider   TEXT NOT NULL,
  name       TEXT NOT NULL,
  PRIMARY KEY (learner_id, provider, name)
) STRICT, WITHOUT ROWID;
CREATE TABLE dictation_editing_prompts (
  learner_id TEXT NOT NULL REFERENCES learners(id) ON DELETE CASCADE,
  mode_id TEXT NOT NULL,
  -- A mode can use the built-in prompt even when it gains other settings.
  instructions TEXT CHECK (length(instructions) > 0),
  PRIMARY KEY (learner_id, mode_id)
) STRICT;
CREATE TABLE dictation_history (
  learner_id TEXT NOT NULL REFERENCES learners(id) ON DELETE CASCADE,
  recording_id TEXT NOT NULL,
  raw_text TEXT NOT NULL,
  final_text TEXT NOT NULL,
  level TEXT NOT NULL CHECK (level IN ('clean', 'grammar', 'rephrase', 'custom')),
  created_at TEXT NOT NULL,
  PRIMARY KEY (learner_id, recording_id)
) STRICT;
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
CREATE TRIGGER learners_funding_immutable
BEFORE UPDATE OF funding_source ON learners
WHEN NEW.funding_source != OLD.funding_source
  AND NOT (OLD.funding_source = 'hosted' AND NEW.funding_source = 'byok')
BEGIN
  SELECT RAISE(ABORT, 'Learner funding cannot change');
END;
CREATE TRIGGER learners_learning_device_identity_insert
AFTER INSERT ON learners
WHEN NEW.learning_device_id = ''
BEGIN
  UPDATE learners SET learning_device_id = lower(hex(randomblob(16))) WHERE id = NEW.id;
END;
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
CREATE TRIGGER sentence_results_legacy_cleanup
AFTER DELETE ON sentence_results
WHEN OLD.key_version = 1
BEGIN
  DELETE FROM sentence_memory_legacy
  WHERE learner_id = OLD.learner_id
    AND NOT EXISTS (
      SELECT 1 FROM sentence_results
      WHERE learner_id = OLD.learner_id AND key_version = 1
    )
    AND NOT EXISTS (
      SELECT 1 FROM sentence_facts
      WHERE learner_id = OLD.learner_id AND key_version = 1
    );
END;
CREATE TRIGGER sentence_facts_legacy_cleanup
AFTER DELETE ON sentence_facts
WHEN OLD.key_version = 1
BEGIN
  DELETE FROM sentence_memory_legacy
  WHERE learner_id = OLD.learner_id
    AND NOT EXISTS (
      SELECT 1 FROM sentence_results
      WHERE learner_id = OLD.learner_id AND key_version = 1
    )
    AND NOT EXISTS (
      SELECT 1 FROM sentence_facts
      WHERE learner_id = OLD.learner_id AND key_version = 1
    );
END;
CREATE TRIGGER reservations_funding_immutable
BEFORE UPDATE OF funding_source ON usage_reservations
WHEN NEW.funding_source != OLD.funding_source
BEGIN
  SELECT RAISE(ABORT, 'Reservation funding cannot change');
END;
CREATE INDEX sessions_learner_idx ON sessions (learner_id);
CREATE INDEX sessions_expires_idx ON sessions (expires_at);
CREATE INDEX check_runs_learner_created_idx ON check_runs (learner_id, created_at);
CREATE INDEX suggestions_run_idx ON suggestions (check_run_id);
CREATE INDEX suggestions_learner_idx ON suggestions (learner_id, status);
CREATE UNIQUE INDEX suggestions_id_learner_idx ON suggestions (id, learner_id);
CREATE INDEX expressions_learner_created_idx ON expressions (learner_id, created_at);
CREATE INDEX practice_tasks_expression_idx ON practice_tasks (expression_id);
CREATE INDEX attempts_task_idx ON attempts (task_id);
CREATE INDEX attempts_previous_idx ON attempts (previous_attempt_id);
CREATE INDEX attempts_learner_status_idx ON attempts (learner_id, status, created_at);
CREATE INDEX detect_runs_learner_created_idx ON detect_runs (learner_id, created_at);
CREATE INDEX word_progress_learner_status_idx ON word_progress (learner_id, status);
CREATE INDEX word_progress_learner_next_idx ON word_progress (learner_id, next_at);
CREATE UNIQUE INDEX word_progress_expression_learner_idx
  ON word_progress (expression_id, learner_id);
CREATE INDEX word_practice_events_word_idx
  ON word_practice_events (learner_id, expression_id, created_at);
CREATE INDEX word_check_entries_learner_idx ON word_check_entries (learner_id, last_shown_on);
CREATE INDEX practice_word_progress_status_idx
  ON practice_word_progress (learner_id, status, updated_at);
CREATE INDEX practice_exercise_pool_lookup_idx
  ON practice_exercise_pool (learner_id, expression_id, rung, created_at);
CREATE INDEX practice_exercise_history_lookup_idx
  ON practice_exercise_history (learner_id, expression_id, used_at, sentence_hash);
CREATE INDEX practice_sessions_learner_created_idx
  ON practice_sessions (learner_id, created_at DESC);
CREATE INDEX practice_session_items_order_idx
  ON practice_session_items (learner_id, session_id, ordinal);
CREATE INDEX practice_session_items_expression_idx
  ON practice_session_items (learner_id, expression_id, answered_at);
CREATE INDEX guest_enrollments_ip_created_idx
  ON guest_enrollments (ip_hash, created_at);
CREATE INDEX invite_redemptions_learner_idx ON invite_redemptions (learner_id, redeemed_at);
CREATE INDEX guest_enrollments_source_created_idx ON guest_enrollments (source, created_at);
CREATE INDEX guest_enrollments_source_ip_created_idx ON guest_enrollments (source, ip_hash, created_at);
CREATE INDEX evidence_events_expression_idx ON evidence_events (learner_id, expression_id, created_at);
CREATE UNIQUE INDEX independent_writing_document_idx
  ON evidence_events (learner_id, expression_id, document_id) WHERE kind = 'independent_writing';
CREATE UNIQUE INDEX independent_speaking_document_idx
  ON evidence_events (learner_id, expression_id, document_id) WHERE kind = 'independent_speaking';
CREATE INDEX practice_output_claims_status_idx
  ON practice_output_claims (status, updated_at);
CREATE UNIQUE INDEX word_progress_identity_idx ON word_progress (expression_id, learner_id);
CREATE INDEX daily_words_learner_day_idx ON daily_words (learner_id, day);
CREATE INDEX learning_events_learner_time_idx
  ON learning_events (learner_id, occurred_at, device_id, device_seq);
CREATE INDEX learning_events_word_time_idx
  ON learning_events (learner_id, word_id, occurred_at, device_id, device_seq);
CREATE UNIQUE INDEX evidence_events_learning_event_idx ON evidence_events (learning_event_id);
CREATE UNIQUE INDEX word_practice_events_learning_event_idx ON word_practice_events (learning_event_id);
CREATE UNIQUE INDEX word_practice_events_reaction_event_idx ON word_practice_events (reaction_event_id) WHERE reaction_event_id <> '';
CREATE UNIQUE INDEX daily_words_learning_event_idx ON daily_words (learning_event_id);
CREATE INDEX budget_dispatches_connection_idx ON budget_dispatches (provider_connection, dispatched_at);
CREATE UNIQUE INDEX word_use_events_document_idx
  ON word_use_events (learner_id, word_id, kind, document_id);
CREATE INDEX word_use_events_learner_time_idx ON word_use_events (learner_id, created_at);
CREATE UNIQUE INDEX word_use_events_learning_event_idx ON word_use_events (learning_event_id);
CREATE UNIQUE INDEX learners_learning_device_idx ON learners (learning_device_id);
CREATE INDEX mistake_events_pattern_idx
  ON mistake_events (learner_id, pattern_key, created_at);
CREATE INDEX erase_requests_learner_idx ON erase_requests (learner_id, id);
CREATE INDEX sentence_results_learner_created_idx ON sentence_results (learner_id, created_at);
CREATE INDEX sentence_results_legacy_idx ON sentence_results (learner_id) WHERE key_version = 1;
CREATE INDEX sentence_results_lru_idx ON sentence_results (learner_id, used_at, created_at, id);
CREATE INDEX usage_reservations_created_idx ON usage_reservations (created_at);
CREATE INDEX usage_reservations_learner_kind_idx
  ON usage_reservations (learner_id, kind, created_at);
CREATE INDEX usage_reservations_open_idx
  ON usage_reservations (created_at) WHERE status = 'reserved';
CREATE INDEX dictation_history_learner_created_idx ON dictation_history (learner_id, created_at DESC);
COMMIT;
