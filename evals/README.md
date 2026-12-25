# Evaluation

Each directory in `cases/` is one pull request:

```
cases/<id>/
  base/       files before the change
  head/       files after the change (complete, not a diff)
  case.json   title, reference defects and scripted replies
```

Instead of `base/` and `head/`, `case.json` can name a public repository and two commits in `source`. They are fetched when the case runs.

A defect is found when a comment lands on the same file and side, within two lines. Every other comment is a false positive. A case without defects is a clean change.

`scripted` holds prepared model replies for `--provider scripted`. Leave it out for cases that are only meant for real models. `rules` holds repository conventions. `walkthrough` says whether the change is one that needs explaining; without it, no walkthrough is asked for. `unread` names changed files that the summary has to list as not reviewed. A prepared finding can have an `outcome` that it must reach, `asks` for code that the judge must be shown first, and `by: overview` for the pass that compares files. A finding with the outcome `asked` is one that has to reach a person as a question. Like a real model, the scripted reviewer only proposes kinds of defects that the prompt asks for.

`earlier` holds a comment from an earlier review with a reply, and whether that reply should make the reviewer take it back.

Cases whose name ends in `-fixed` are twins: the same change with the defect repaired. A reviewer that reports both versions has recognised a pattern and not read the code.

## Public benchmarks

```sh
export GITHUB_TOKEN=...      # to look up commits
git clone https://github.com/review-bench/ReviewBench
bun src/cli.ts import --format reviewbench --input ReviewBench --output evals/reviewbench --limit 20
bun run eval --provider anthropic --dataset evals/reviewbench --match-provider openai
```

| Format | Reads | Notes |
|---|---|---|
| `reviewbench` | [ReviewBench](https://github.com/review-bench/ReviewBench) (MIT) | Keeps confirmed defects that the pull request introduced or made worse |
| `martian` | [Martian Code Review Bench](https://github.com/withmartian/code-review-benchmark) (MIT) | Defects have no position. Commits are looked up, so a pull request that was pushed to later differs from the original |
| `swe-prbench` | SWE-PRBench (CC BY 4.0) | Human review comments, not confirmed defects. A comment without a match is not proof of a false positive |

A defect without a position is compared by a model. Use `--match-provider` to pick one that is not being measured. That costs extra and is not part of the reported cost.

These sets also count style, tests and documentation, which this reviewer leaves out on purpose. Expect lower recall than the pipeline is aiming for. AACR-Bench and CRJudgeBench have no importer: their file formats could not be confirmed.

## Reading the numbers

- "Critical and high-severity defects that a person gets to see" is the number to watch when nothing may slip through. It counts verified comments, findings over the limit and unconfirmed ones. Behind it stands where the others were lost: "not proposed" needs a better reader or more context, and anything else is a gate that turned down something true. `--min-surfaced 90` makes the command fail below 90%.
- "Needless questions" is what that costs: unconfirmed findings where there is no defect.
- Precision is `n/a` when nothing was published. A silent reviewer does not have perfect precision.
- "Judge alone" compares only the judge's decisions with the reference. Low judge precision means that it lets bad proposals through. Low judge recall means that it throws good ones away, and then a better reviewer prompt will not help. Defects without a position are left out.
- `--runs 3` repeats every case and shows how many gave the same result each time. A difference between two configurations that is smaller than the difference between two runs of one of them means nothing.
- "At least" is the lower end of a 95% interval. It takes more than 50 findings without a mistake before it says 95%, so a handful of cases proves little.
- With real models, `evaluate` also shows what other values of `min-quality-score` would have published. The scores are recorded, so trying them costs nothing. Pick a limit on one set of cases and confirm it on another.
- F0.5 weighs precision more than recall.
- Reference sets miss real defects. Have a person look at the false positives before you trust the precision figure, and do not let the production judge grade itself. `evaluate` warns when it would.

## Experiments

`baseline` → `context` → `verified` → `judged` → `adversarial` → `direct` → `full` add one stage at a time. `single-strong` is one pass of the strong model with the same context. If `full` does not beat it, the extra stages are not worth their cost. `verdict-first` is `full` with a judge that decides before it gives its reasons. If it is just as good, the order of the fields does not matter for your model.

## Is the budget large enough?

`bun src/cli.ts replay --repo DIR --limit 30` reviews the latest commits of a local repository with stand-in replies of a typical size. It shows how many reviews stay incomplete and what they cost, by size of the change. No model is called, so it says nothing about findings. Compare the token counts with the reports of real reviews before you rely on the amounts.
