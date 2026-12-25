# Deep Review

AI code review for GitHub pull requests that only comments when it can show evidence. It runs entirely inside GitHub Actions with your own Anthropic API key. There is no backend and no database.

A cheap model proposes findings. Code checks that every reference is real. A stronger model tries to disprove what is left. Fixed rules decide what gets posted. When the evidence is not enough, it says nothing.

> **Status: early.** The pipeline is tested with scripted model replies. Precision, recall, cost and latency have not been measured with real models on real pull requests yet. See [Evaluation](#evaluation).

## Set it up

1. Add an `ANTHROPIC_API_KEY` secret to the repository.
2. Add `.github/workflows/ai-review.yml`:

```yaml
name: AI Code Review
on:
  pull_request_target:
    types: [opened, synchronize, reopened, ready_for_review, labeled]
permissions:
  contents: read
  pull-requests: write
concurrency:
  group: ai-review-${{ github.repository }}-${{ github.event.pull_request.number }}
  cancel-in-progress: true
jobs:
  review:
    if: github.event.pull_request.draft == false
    runs-on: ubuntu-latest
    timeout-minutes: 10
    steps:
      - uses: dipjyotimetia/deep-review@FULL_COMMIT_SHA
        with:
          github-token: ${{ github.token }}
          anthropic-api-key: ${{ secrets.ANTHROPIC_API_KEY }}
```

Pin the action to a full commit SHA. Do not add a checkout of the pull request to this job: `pull_request_target` has access to secrets, and Deep Review reads the code as git objects without checking it out.

Pull requests from forks are reviewed after a maintainer adds the `ai-review-approved` label. The label stays valid for later pushes, so the most a fork can cost you is the budget per push.

## Configure it

Optional, in `.github/ai-review.yml`. It is always read from the target branch, so a pull request cannot change its own review. Every key has a default, and unknown keys are errors.

```yaml
version: 1
review:
  profile: balanced          # economy ($0.05), balanced ($0.15) or deep ($0.50) per review at most
  max-inline-comments: 10
budget:
  max-cost-usd: 0.10
categories:
  performance: false
paths:
  exclude: ["**/*.lock", "**/generated/**"]
```

[`schemas/config.schema.json`](schemas/config.schema.json) lists everything. `AGENTS.md`, `CLAUDE.md`, `CONTRIBUTING.md` and `.github/review-rules.md` are used as project conventions when they exist.

Outputs: `status` (`complete`, `partial`, `skipped`, `failed` or `stale`), `findings`, `cost-usd` and `report-path`. The JSON report has every decision and no source code.

## Use it locally

Needs [Bun](https://bun.sh) 1.4 or later.

```sh
bun install
export ANTHROPIC_API_KEY=...

bun src/cli.ts review --local --base main             # your branch
bun src/cli.ts review --repo owner/repo --pr 142 --dry-run
bun src/cli.ts explain --finding F-001                # why was this published or dropped?
bun src/cli.ts config validate
```

## How it works

| Stage | What happens |
|---|---|
| Snapshot | Base, head and merge base commits are fixed. If the pull request changes during the review, the result is discarded. |
| Change units | Tree-sitter maps changed lines to functions and types, and rules score their risk. |
| Evidence | Definitions, callers, tests and the previous version are collected. Each item gets an ID and a hash. |
| Hypotheses | Haiku reviews everything. Sonnet reviews high-risk code directly as well. Static rules add their own. |
| Verification | Made-up IDs, quotes, symbols and positions are rejected without a model call. |
| Judgement | Sonnet tries to disprove each finding. Critical ones need a second acceptance. Missing context is looked up once. |
| Policy | Mandatory gates, then a weighted score, then limits per file and per review. |
| Publication | Existing comments are read before anything is posted, also after a timeout. |

[docs/architecture.md](docs/architecture.md) has the details, and [docs/threat-model.md](docs/threat-model.md) covers security.

Go, TypeScript, JavaScript, Python, Rust and Java are parsed with bundled grammars. Protobuf, Terraform, C#, Kotlin, Swift, Scala, PHP and GraphQL use simpler block detection. Everything else is reviewed by diff section.

## Evaluation

```sh
bun run eval --provider scripted                      # free: checks the pipeline's decisions
bun run eval --provider anthropic                     # real models, costs money
bun run eval --provider anthropic --experiment all    # what is each stage worth?
```

Scripted results always look perfect, because the replies are written in advance. They show that the gates work, not that the models find bugs. The 12 bundled cases are a smoke test. A quality claim needs a larger, human-reviewed dataset: see [evals/README.md](evals/README.md).

## Cost

The limit is enforced before every request: the worst case is reserved first, and a request that does not fit is not sent. A timeout counts as spent. If the budget runs out, the review is reported as incomplete. Changes too large for the limits are reviewed riskiest code first, and the summary says how much was covered. For those, raise `max-cost-usd` and `max-model-calls` together. Keep a spending limit in the Anthropic Console as well, because only the provider knows the final bill.
