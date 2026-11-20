# Starter intake simulation

Run from the repository root:

```sh
./node_modules/.bin/tsx eval/sim/starter-intake/run.ts
```

The script reports the fourteen-day below-level share and the first-day starter
words for an Intermediate B1 and Advanced B2 guest. The fourteen-day share keeps
the original measured scenario. The first-day comparison completes a real
production Word check round with 24 `know_unused` answers, then calls the
production `pickSessionWords` path. The before values come from wave 23
acceptance; after values are live. No server, real database, model, network,
browser, credentials or learner data is used, and nothing is written to a file
or cache.

## Profiles

| Profile | Level | Translation language |
|---|---|---|
| Beginner | A2 | none |
| Intermediate | B1 | none |
| Advanced | B2 | none |
| Intermediate-RU | B1 | `ru` |

After each day the script models a finished learning day: only the synthetic
starter rows added on that day move to `status = 'ready'`. The next call then
sees fewer Learning words and the normal `REPLENISH_LEARNING_BELOW` path can add
another batch. This mirrors the production intake without reimplementing its
filters.

For every profile the script prints the count of all new starter rows and how
many of them are strictly below the learner's level:

- A2 has no lower band, so its share is always 0.
- B1 counts A2 rows.
- B2 counts A2 and B1 rows.

## Baseline and live numbers

The **Before (baseline)** column is a fixed reference measured by the parent
session with the production `pickSessionWords` on the unchanged commit:

- source: parent run of production `pickSessionWords`
- commit: `5f3cff34d70e02c7381f664142d79fda18781bfe`
- start day: 2026-11-17 UTC, 14 days, same daily drain loop
- values: Beginner 0/70, Intermediate 35/70, Advanced 53/70,
  Intermediate-RU 35/70

The **After (live)** column is computed at run time from the checkout the script
runs in. Against the unchanged commit above it reproduces the baseline exactly.
Against a checkout that carries the task S intake change it shows that change's
effect; it is not a stored result. The script fails if either Intermediate or
Advanced exceeds the configured below-level share in `priority/settings.ts`.

Run against the unchanged commit, the baseline and live columns match, which
checks that this simulation loop reproduces the measured problem. Run against
the changed intake, the expected final result is at most 10 percent below the
level for Intermediate and Advanced. The script only prints numbers; it does
not decide acceptance.
