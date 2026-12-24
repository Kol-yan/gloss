# Practice ladder simulation

Run from the repository root:

```sh
./node_modules/.bin/tsx eval/sim/practice-ladder/run.ts
```

The first table counts the hints of every starter word in a task where the
learner writes the word, without a clue from a model: once with the meaning
only, and once with the entry's own example as the gap sentence, which is the
hardest case because the hint may not repeat it.

The other tables follow a word through seven rounds planned by the production
code on an in-memory database. The learner says after the first task how well
they knew the word and then answers by a fixed script. A cell holds the kind of
task and, in brackets, the word's stored rung before the answer. Three words
take part in each round, so the first task differs between them. The kinds of recall
task on the top rungs rotate by a random round id, so they differ between runs.

Free-answer tasks are left out, because they need a model. No server, model,
network or learner data is used, and nothing is written. The run takes a few
seconds.
