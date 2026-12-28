ALTER TABLE learners ADD COLUMN dictation_editing_json TEXT;

CREATE TABLE dictation_editing_prompts (
  learner_id TEXT NOT NULL REFERENCES learners(id) ON DELETE CASCADE,
  mode_id TEXT NOT NULL,
  -- A mode can use the built-in prompt even when it gains other settings.
  instructions TEXT CHECK (length(instructions) > 0),
  PRIMARY KEY (learner_id, mode_id)
) STRICT;
