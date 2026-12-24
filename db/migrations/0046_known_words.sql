-- "I use it" answers in practice take a word out of learning until a rare check
-- goes wrong. `known_since` holds the time of that answer.
ALTER TABLE word_progress ADD COLUMN known_since TEXT;
ALTER TABLE word_move_undo ADD COLUMN previous_known_since TEXT;

-- Earlier answers changed nothing, so those words kept coming. Apply the same
-- rule to them now, unless the learner has since missed the word, called it too
-- hard or moved it by hand. Answers and ratings stay as they are.
UPDATE word_progress
SET known_since = (
  SELECT f.updated_at FROM practice_word_familiarity f
  WHERE f.learner_id = word_progress.learner_id AND f.expression_id = word_progress.expression_id
    AND f.rating = 'actively_using'
    AND NOT EXISTS (
      SELECT 1 FROM word_practice_events e
      WHERE e.learner_id = f.learner_id AND e.expression_id = f.expression_id
        AND ((e.created_at > f.updated_at AND e.correct = 0 AND e.ai_verdict IS NOT 'unavailable')
          OR (e.reaction = 'too_hard' AND e.reaction_created_at > f.updated_at))
    )
    AND NOT EXISTS (
      SELECT 1 FROM word_move_undo m
      WHERE m.learner_id = f.learner_id AND m.expression_id = f.expression_id
        AND m.moved_to <> 'ready' AND m.moved_at > f.updated_at
    )
)
WHERE status <> 'hidden';

-- The next look is 30 days after the last one, or later if already planned so.
UPDATE word_progress
SET status = CASE WHEN status = 'active' THEN 'active' ELSE 'ready' END,
    rung = MAX(rung, 2),
    consecutive_errors = 0,
    next_at = MAX(COALESCE(next_at, ''),
      strftime('%Y-%m-%dT%H:%M:%fZ', MAX(known_since, COALESCE(last_practiced_at, '')), '+30 days'))
WHERE known_since IS NOT NULL;

UPDATE expressions
SET next_practice_at = (
  SELECT p.next_at FROM word_progress p
  WHERE p.learner_id = expressions.learner_id AND p.normalized = lower(trim(expressions.text))
)
WHERE EXISTS (
  SELECT 1 FROM word_progress p
  WHERE p.learner_id = expressions.learner_id AND p.normalized = lower(trim(expressions.text))
    AND p.known_since IS NOT NULL
);
