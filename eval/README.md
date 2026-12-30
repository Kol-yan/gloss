# Evaluation

How gloss measures the models it recommends. The recommendations and the reasons are in
[Which models gloss uses](../docs/models.md). To compare models per job on quality,
speed and cost, use the [model bench](bench/README.md); all its texts were made up for it.

## Current results, December 2026

| Job | Set | Muse Ember 1.1 | GPT-OSS 120B | Muse Spark 1.3 |
|---|---|---:|---:|---:|
| Checking text, texts fully right | `proofread`, 200 texts | 186 | 183 (Groq) | not run |
| Checking answers, answers judged right | `practice-output`, 60 answers | 59 | not run | 55 |

The checking row is from 26 December: both models got all 200 texts, and for each
of them one request timed out and counts as not right.

[proofread-v10](results/2026-12-24-proofread-v10.md) measures the same checking prompt two
days earlier, when the GPT-OSS 120B run stopped at its cost cap after 182 texts:
clearer versions of heavy sentences, words to learn offered in a text, and the goals it
misses.

These are measurements of one day, not a guarantee for other models, prompts or inputs.

## Earlier runs

Kept because the scripts here use them or because the job has since been replaced.

- [proofread-v9](results/2026-11-03-proofread-v9.md), 3 November 2026: the first corpus, 40
  cases, with an earlier prompt. The LanguageTool comparison reads this file.
- [LanguageTool, Harper and AI](results/2026-11-03-languagetool-bakeoff.md): the three on that
  corpus.
- [evaluation-v4](results/2026-11-03-evaluation-v4.md): the evaluator of saved expressions,
  since removed. `run-evaluation.ts` now runs the bench role `practice-output`.

The runners make live model calls only when you pass `--live`, and stop at their spending
cap.
