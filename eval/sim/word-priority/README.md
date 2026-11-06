# Word priority simulation

Run from the repository root, with the installed dependencies:

```sh
./node_modules/.bin/vitest run --config eval/sim/word-priority/vitest.config.mts
```

No server, browser, build, credentials or paid calls are needed. Each run opens
an in-memory SQLite database with the real migrations. `fetch` is blocked and
the harness asserts zero provider reservations. All learner data is synthetic.

The real onboarding round, intake, word selector, session preparation, issuance,
answer checking, hint handling, reveal protection, progress persistence and
session completion run unchanged. Only `takePoolExercise` is replaced with a
deterministic generated exercise. Provider output quality, exercise cache
fallback, HTTP/authentication, real speech/writing and UI are outside this test.

Four personas start at B1, B2, B2 and C1. A real 24-entry Word check round gets
synthetic answers. The harness then inserts eight saved-expression fixtures per
persona through valid suggestion/expressions rows: six familiar but unused and
two new. Production code materializes these fixtures as words. No ongoing saves
or spontaneous real-writing uses are simulated in the longitudinal runs.

Seed 20261105 controls prior knowledge and answers. IDs use a deterministic UUID
sequence to make score ties reproducible. Normal runs schedule one session per
UTC day for 30 days, starting the day after Word check. All-success and all-fail
controls use identical initial states. Another control starts sessions ten
minutes apart. The expanded catalog diagnostic explicitly calls the real
`seedStarterWords` helper; it is separate from the normal production path.
Two alternative seeds vary both synthetic initial knowledge and answer draws.

Correct-answer probabilities depend on stored knowledge status and actual
exercise rung. The full probability matrix and hint rates are in
`results/simulation.json`. Interests shape only synthetic initial knowledge and
the selected saved fixtures; they are not a production selection input. A
control changes the stored learner level while keeping the word inputs fixed.
This tests the mechanism; it does not measure how people learn.

`new`, `edge` and `review` are exclusive measurement categories: first meeting
in Learning; Ready; and every other previously started/Active word. Production
slots (`learn`, `activate`, `keep`) are exported separately. The `early` field
means the selected word's existing `next_at` was later than the session time.

Outputs:

- `results/simulation.json`: inputs, diagnostics and all runs.
- `results/answers.csv`: every selected word, answer, probability, state and return time.
- `results/sessions.csv`: every session, its full ordered list and mix.
- `results/words.csv`: final word inventory, selection counts and exclusion reasons.
- `results/TABLES.md`: readable summary and all 120 baseline session examples.
- `results/MEASUREMENTS.md`: compact diagnostics, transitions and coverage statistics.
- `results/reproducibility.json`: canonical result hash and replay check.

The baseline engineer run is repeated internally and compared in full. Repeating
the command produces identical result artifacts. Assertions protect experiment
boundaries and diagnostic observations; no production rules are reimplemented.
