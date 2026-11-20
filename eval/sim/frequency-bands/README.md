# Frequency lookup simulation

Run from the repository root:

```sh
./node_modules/.bin/tsx eval/sim/frequency-bands/run.ts
```

The script compares the wave 23 acceptance labels with current production
lookup for the affected words, then prints at least 300 base-like words chosen
from their own `core` or `common` table rows, plus direct-row probes for words
whose spellings resemble suffix forms and `bring in`. It asserts that lookup
matches each selected word's own row, and that the own core rows win for `this`,
`his`, `need`, `morning`, `bring`, `during` and `nothing`. It uses the real
generated table and lookup function; no model, network, browser or learner data
is involved.
