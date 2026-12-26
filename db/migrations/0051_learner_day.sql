-- The learning day starts at the person's midnight. This row remembers the
-- latest day, when it began and in which time zone, so a move to another zone
-- neither repeats a day nor skips the work done in it.
CREATE TABLE learner_days (
  learner_id TEXT PRIMARY KEY REFERENCES learners (id) ON DELETE CASCADE,
  day        TEXT NOT NULL CHECK (day GLOB '????-??-??'),
  started_at TEXT NOT NULL,
  time_zone  TEXT NOT NULL CHECK (length(time_zone) BETWEEN 1 AND 64)
) STRICT;

-- Until now a day was a UTC day. Carry over the last one that holds a choice of
-- words, a round of Word check or a new word.
INSERT INTO learner_days (learner_id, day, started_at, time_zone)
SELECT learner_id, MAX(day), MAX(day) || 'T00:00:00.000Z', 'UTC' FROM (
  SELECT learner_id, day FROM daily_word_days
  UNION ALL SELECT learner_id, introduced_on FROM word_progress WHERE introduced_on IS NOT NULL
  UNION ALL SELECT learner_id, last_shown_on FROM word_check_entries WHERE last_shown_on IS NOT NULL
)
WHERE day GLOB '[0-9][0-9][0-9][0-9]-[0-9][0-9]-[0-9][0-9]'
GROUP BY learner_id;
