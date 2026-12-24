-- Separate unambiguous context sentence pinning one sense for polysemous
-- targets. NULL on rows generated before this column: claim path treats a
-- missing/invalid value as unusable for polysemous words and regenerates,
-- without touching learner progress.
ALTER TABLE practice_exercise_pool ADD COLUMN sense_context TEXT;
