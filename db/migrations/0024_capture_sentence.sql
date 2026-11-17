-- Keep the source context the learner selected when saving a word.
ALTER TABLE expressions ADD COLUMN source_sentence TEXT
  CHECK (source_sentence IS NULL OR length(source_sentence) <= 200);
