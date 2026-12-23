# Word priority simulation

Run from the repository root, with the installed dependencies:

```sh
./node_modules/.bin/vitest run --config eval/sim/word-priority/vitest.config.mts
```

No server, browser, credentials or paid calls are needed. Each run opens an
in-memory SQLite database with the real migrations and takes about 25 seconds. Model roles use the
repository's deterministic mock provider; `fetch` is blocked and the harness
checks that mock reservations occur without network attempts. All learner data
is synthetic.

The real onboarding round, intake, word selector, session preparation, pool
persistence and selection, quality checks, translation requests, issuance,
answer checking, output evaluation, hint handling, reveal protection, progress
persistence and session completion run unchanged. Only exercise generation is
replaced by deterministic fixtures; output evaluation and other model roles go
through the repository mock provider. HTTP/authentication, microphone input,
transcription, dictation cleanup and UI are outside this test. Mock-provider
judgments are deterministic fixtures and do not measure human learning or model
quality.

Six personas start at A2, B1, B2, B2, C1 and C1. They include regular practice
with and without personal saves, plus an irregular saver whose 30 sessions span
gaps of different lengths. A real 24-entry Word check round gets
synthetic answers. Four personas each receive eight saved
expression fixtures through valid suggestion/expressions rows: six familiar
but unused and two new. The irregular saver receives three; the advanced
no-saves persona receives none. Saved fixture metadata stays separate from the
engine source and curated frequency band. Production code materializes these
fixtures as words.
Word bands first consult the generated Google Books Ngram table
(`src/server/learning/priority/frequency-bands-data.ts`: 159812 words,
1483383 bytes); the rule-based estimate is only the fallback for table misses.
A saved expression takes its band from this table even when a curated starter
entry has the same text; starter words keep their curated band.
No ongoing saves are simulated. One extra engineer run keeps the same practice
pattern and adds a deterministic English dictation fixture. It calls the
production `recordSpeechEvidence` journal before the day's session with a
synthetic canonical-audio identity, so the normal engine sync sees it. The run
speaks one saved phrase, replays the same document, adds a non-English clip, a
too-early document and a document three days later. Only the first and spaced
documents count; the target becomes Active in the dictation run while the
matching all-success practice-only control stays at zero. No microphone, audio
upload, transcription or clean-up model is involved. This synthetic recorder
fixture exercises the journal-to-engine mechanism only; HTTP route handling,
cancellation and transcript lifecycle are covered by server tests.

Seed 20261105 controls prior knowledge and answers. IDs use a deterministic UUID
sequence to make score ties reproducible. Regular runs schedule one session per
UTC day for 30 days, starting the day after Word check. The irregular profile
uses 30 sessions over 54 days with deterministic clusters and gaps. All-success and all-fail
controls use identical initial states. Another control starts sessions ten
minutes apart. A replenishment diagnostic observes the bounded additions made
by the normal production picker. Two alternative seeds vary both synthetic
initial knowledge and answer draws. The settings metadata records that saved
words come first, the current first-task target is seven days, and reason data
is returned by APIs only. These are provisional agent-selected settings, not
owner approvals.

Correct-answer probabilities depend on stored knowledge status and actual
exercise rung. Output tasks use the repository mock provider's deterministic
rubric. The full probability matrix and hint rates are in
`results/simulation.json`. Interests shape only synthetic initial knowledge;
they are not a production selection input. The self-report remains the chosen
starting group, while the measured Word check level comes from the durable
answered round and stays stable when the control changes self-report. New Word
check answers do not consume an introduction place: the first actual session
selection does. The daily cap therefore permits same-day practice after the
check.

The real-use probe records independent writing and speech in distinct
documents. Two documents on the same day count as one spaced use; a third
document three days later can make the word Active. A direct sync without
evidence, text inside an assisted range, a repeated speech document and a
non-English transcript do not count. Practice-only longitudinal runs have no
real-use evidence, so their Active count is expected to remain zero; the
dictation control reaches one Active word. This tests the mechanism; it does
not measure how people learn.

`new`, `edge` and `review` are exclusive measurement categories: first meeting
in Learning; Ready; and every other previously started/Active word. Production
slots (`learn`, `activate`, `keep`) are exported separately. The `early` field
means the selected word's existing `next_at` was later than the session time;
the harness asserts there are none. It also asserts that no word appears in
more than three consecutive sessions and that every feasible saved fixture
receives its first task within the seven-day target.

Replenishment can grow the final eligible pool beyond the original input. The
reports keep both cohorts visible: `unselectedInitialCohort` uses the original
pre-session pool, while `neverSelected` uses the final eligible pool, including
late additions. Active counts show both their final-eligible and original
cohort denominators. Empty sessions are valid in an all-fail run when no words
are due; the simulator does not require every session to contain eight items.
Baseline measurements also show task shares by source and pre-answer status,
calendar-day wait from save to first selected task, same-day repeats, and the
independent-use journal evidence for each Active word. A profile with no saves
reports the saved-word wait as not applicable.

## Last recorded run

Run on 2026-12-22 with seed 20261105: 24 runs, 720 sessions, 5563 answers, no
network attempts. The normal ("baseline") runs:

| Persona | Level | Saved | Words at start / end | New / Ready / review tasks | Correct | Longest wait for a saved word |
|---|---|---:|---:|---|---:|---:|
| engineer | B2 | 8 | 23 / 49 | 32 / 172 / 36 | 166 of 240 | 2 days |
| marketing | B2 | 8 | 23 / 49 | 32 / 162 / 46 | 157 of 240 | 2 days |
| researcher | C1 | 8 | 28 / 57 | 30 / 183 / 27 | 177 of 240 | 2 days |
| beginner | B1 | 8 | 24 / 48 | 30 / 187 / 23 | 183 of 240 | 2 days |
| advanced_no_saves | C1 | 0 | 17 / 52 | 30 / 189 / 21 | 182 of 240 | none saved |
| irregular_saver | A2 | 3 | 23 / 49 | 30 / 174 / 36 | 177 of 240 | 1 day |

- No word came back before its return date, and none appeared in more than three
  sessions in a row.
- Practice alone never made a word Active. In the dictation run one word did,
  after independent use on two separate days.

These are results of the rules with synthetic answers, not of human learning.

## Output files

The run writes about 25 MB to `results/`, which Git ignores:

- `results/simulation.json`: inputs, diagnostics and all runs.
- `results/answers.csv`: every selected word, answer, probability, state and return time.
- `results/sessions.csv`: every session, its full ordered list and mix.
- `results/words.csv`: final word inventory, selection counts and exclusion reasons.
- `results/TABLES.md`: readable summary and all 180 baseline session examples.
- `results/MEASUREMENTS.md`: compact diagnostics, transitions and coverage statistics.
- `results/reproducibility.json`: canonical result hash, replay check, mock
  provider reservations and blocked network attempts.
- `results/manifest.json`: git revision and SHA-256 of the listed sources and outputs.

The baseline engineer run is repeated internally and compared in full. Repeating
the command on the same revision produces identical files. Assertions protect experiment
boundaries and diagnostic observations; no production rules are reimplemented.
