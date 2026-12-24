# First words simulation

Run from the repository root:

```sh
./node_modules/.bin/tsx eval/sim/first-words/run.ts
```

Five invented learners (A2, B1, B2, C1 and one who answers "I use it" almost
everywhere) choose a level, answer the Word check and practise once a day on the
production code. The script prints the first 15 words each of them meets, once
with the Word check first and once with a round opened before it, and then the
level measured for 60 learners of each kind.

Answers follow a fixed table of chances by the distance between a word's level
and the learner's. The table is an assumption, not data from real learners: it
shows whether the rules behave as intended, not how real people score. The "I
use it" learner is measured C1 by design, because the answers are taken at their
word.

No server, model, network or learner data is used, and nothing is written.
