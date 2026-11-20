# Words of the day simulation

Run from the repository root:

```sh
./node_modules/.bin/tsx eval/sim/words-of-the-day/run.ts
```

The run calls the production `chooseDailyWords` selector for fourteen synthetic
days and for Advanced B2 and Intermediate B1 guest pools. The level comparison
prints the old selection without a learner level and the live selection with
one, then asserts that at-level known-but-unused words lead and no result is
over one band below. The fourteen-day pass also asserts saved-word ordering,
the previous-day rest rule and the two-day rotation. No server, database,
model, network, browser or learner data is used.
