# Deep Review

AI code review for GitHub pull requests that only comments when it can show evidence. It runs entirely inside GitHub Actions, with your own API key or AI subscription. There is no backend and no database.

A cheap model proposes findings. Code checks that every reference is real. A stronger model tries to disprove what is left. Fixed rules decide what gets posted. When the evidence is not enough, it says nothing.

> **Status: early.** The pipeline is tested with scripted model replies and local stand-ins for each provider's API. Precision, recall, cost and latency have not been measured with real models on real pull requests yet. See [Evaluation](#evaluation).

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
    timeout-minutes: 20 # longer than the time limit of any profile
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

Outputs: `status` (`complete`, `partial`, `skipped`, `failed` or `stale`), `findings`, `cost-usd`, `report-path`, `sarif-path` and `reproduction-plan-path`. The JSON report has every decision and no source code.

## Choose a provider

Set `models.provider` in the configuration, or the action's `provider` input.

| Provider | Credentials | Default models (small, strong) |
|---|---|---|
| `anthropic` (default) | `anthropic-api-key` | `claude-haiku-5-5`, `claude-sonnet-5-6` |
| `openai` | `openai-api-key` | `gpt-6-luna`, `gpt-6.2-sol` |
| `gemini` | `gemini-api-key` | `gemini-3.5-flash-lite`, `gemini-3.8-flash` |
| `openai-compatible` | `openai-compatible-api-key`, if the server wants one | none, set `base-url` and every `model` |
| `claude-code`, `codex`, `copilot` | a subscription, see [docs/subscriptions.md](docs/subscriptions.md) | see there |

**Give it a second key, and another vendor judges.** A judge from another vendor does not share the blind spots of the model that proposed the finding. When the action gets a key for a second vendor, that vendor's strong model becomes the judge. Critical findings then need the approval of both, or of a third vendor if there is a key for one as well.

```yaml
        with:
          anthropic-api-key: ${{ secrets.ANTHROPIC_API_KEY }}   # proposes
          openai-api-key: ${{ secrets.OPENAI_API_KEY }}         # judges
```

With one key, the same vendor's strong model judges. You can also choose for each role, and what you write wins. `cross-vendor-judge: false` turns the automatic choice off:

```yaml
models:
  provider: anthropic
  judge: { provider: gemini }
  escalation: { provider: openai }
```

Code goes to the providers you name or give a key for, and to no other. If one of them fails, there is no silent switch. When none of the credentials are there the review is skipped, and when only some are missing it fails.

Models that are not in the built-in price table need a price under `models.pricing`, because the budget cannot be enforced without one.

## More it can do

**Close what was fixed.** After a push, open findings whose code changed are checked again. Fixed ones get a note in the comment. GitHub only lets the workflow token resolve the thread as well if the job has `contents: write`. That is a lot of permission for a small convenience, so the example above leaves it out.

**Listen to replies.** Reply to a comment, and the next review acts on it. This needs no command:

| Reply | What happens |
|---|---|
| "Won't fix", "accepted risk" | Closed. It is not checked or reported again |
| "False positive", "by design", "not a bug" | The same, and counted as a mistake of the reviewer |
| A reason, such as "the caller checks for null" | The judge reads it next to the code. If the code proves it, the finding is withdrawn. If not, the comment says why it stays open |

Start the reply with those words. Only owners, members and collaborators count, and GitHub does not always show the workflow that somebody is a member of the organisation when they keep that private. Replies are read when a review runs, so after the next push. `review.read-replies: false` turns this off.

**Code scanning.** The `sarif-path` output holds the verified findings. Give the step `id: review` and the job `security-events: write`:

```yaml
      - if: steps.review.outputs.sarif-path != ''
        uses: github/codeql-action/upload-sarif@536ab0cf61cdc964bbc218ac93b5274e7c297b2c # v4.39.7
        with:
          sarif_file: ${{ steps.review.outputs.sarif-path }}
          ref: refs/pull/${{ github.event.pull_request.number }}/head
          sha: ${{ github.event.pull_request.head.sha }}
```

**Results of other linters.** Tools that need a build, such as CodeQL, clippy or golangci-lint, can run in a job of their own without secrets. Pass their SARIF files in `sarif-files`. Results on changed lines are judged like any other finding.

**Traces and metrics.** Set the standard `OTEL_EXPORTER_OTLP_ENDPOINT` and `OTEL_EXPORTER_OTLP_HEADERS` as `env` on the step. Timings, counters, cost and status are sent, with the repository name and pull request number. Code and findings are not.

**Reproduce defects.** Serious findings can be tested in a sandbox. This is off by default: see [docs/reproduction.md](docs/reproduction.md).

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
| Hypotheses | The small model reviews everything. The strong one reviews high-risk code directly as well. Static rules add their own, some of them with type information for TypeScript. |
| Verification | Made-up IDs, quotes, symbols and positions are rejected without a model call. |
| Judgement | The strong model tries to disprove each finding. Critical ones need a second acceptance. Missing context is looked up once. |
| Policy | Mandatory gates, then a weighted score, then limits per file and per review. |
| Publication | Existing comments are read before anything is posted, also after a timeout. |

[docs/architecture.md](docs/architecture.md) has the details, and [docs/threat-model.md](docs/threat-model.md) covers security.

Go, TypeScript, JavaScript, Python, Rust and Java are parsed with bundled grammars. Protobuf, Terraform, C#, Kotlin, Swift, Scala, PHP and GraphQL use simpler block detection. Everything else is reviewed by diff section.

## Evaluation

```sh
bun run eval --provider scripted                      # free: checks the pipeline's decisions
bun run eval --provider anthropic                     # real models, costs money
bun run eval --provider anthropic --experiment all    # what is each stage worth?
bun src/cli.ts import --format reviewbench --input ReviewBench --output evals/reviewbench --limit 20
```

Scripted results always look perfect, because the replies are written in advance. They show that the gates work, not that the models find bugs. The 17 bundled cases are a smoke test. A quality claim needs a larger, human-reviewed dataset: see [evals/README.md](evals/README.md).

## Cost

The limit is enforced before every request: the worst case is reserved first, and a request that does not fit is not sent. A timeout counts as spent. If the budget runs out, the review is reported as incomplete. Changes too large for the limits are reviewed riskiest code first, and the summary says how much was covered. For those, raise `max-cost-usd` and `max-model-calls` together. Keep a spending limit in your provider's console as well, because only the provider knows the final bill. Subscriptions are counted at API prices where there is one, so the limit still holds back runaway use.
