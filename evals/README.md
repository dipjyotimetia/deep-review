# Evaluation

Each directory in `cases/` is one pull request:

```
cases/<id>/
  base/       files before the change
  head/       files after the change (complete, not a diff)
  case.json   title, reference defects and scripted replies
```

A defect is found when a comment lands on the same file and side, within two lines. Every other comment is a false positive. A case without defects is a clean change.

`scripted` holds prepared model replies for `--provider scripted`. Leave it out for cases that are only meant for real models.

To use another dataset, convert it to this layout and pass `--dataset DIR`. There are no importers for ReviewBench, CRJudgeBench or Martian Code Review Bench yet.

## Reading the numbers

- Precision is `n/a` when nothing was published. A silent reviewer does not have perfect precision.
- F0.5 weighs precision more than recall.
- Reference sets miss real defects. Have a person look at the false positives before you trust the precision figure, and do not let the production judge grade itself.

## Experiments

`baseline` → `context` → `verified` → `judged` → `adversarial` → `full` add one stage at a time. `single-strong` is one pass of the strong model with the same context. If `full` does not beat it, the extra stages are not worth their cost.
