# Words of the day simulation

Run from the repository root:

```sh
./node_modules/.bin/tsx eval/sim/words-of-the-day/run.ts
```

The run calls the production `chooseDailyWords` selector and the shared UTC day
and settings helpers for fourteen synthetic days. It prints each selected list
and the words used the day before, then asserts the saved-word ordering, the
previous-day rest rule and the two-day rotation. No server, database, model,
network, browser or learner data is used.
