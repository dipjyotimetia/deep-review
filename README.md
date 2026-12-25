# Deep Review

AI code review for GitHub pull requests that only comments when it can show evidence. It runs entirely inside GitHub Actions, with your own API key or AI subscription. There is no backend and no database.

A cheap model proposes findings. Code checks that every reference is real. A stronger model tries to disprove what is left. Fixed rules decide what gets posted. When the evidence is not enough, it says nothing, with one exception: a possible critical defect or serious security hole that the models cannot agree on is put to a person as a question. When code was not read, or something critical is open, the check fails.

> **Status: early.** The pipeline is tested with scripted model replies and local stand-ins for each provider's API. Precision, recall, cost and latency have not been measured with real models on real pull requests yet. See [Evaluation](#evaluation).

## Set it up

1. Add an `ANTHROPIC_API_KEY` secret to the repository.
2. Add `.github/workflows/ai-review.yml`:

```yaml
name: AI Code Review
on:
  pull_request_target:
    # "edited" is there because a pull request can be pointed at another branch.
    types: [opened, synchronize, reopened, ready_for_review, labeled, edited]
permissions: {}
concurrency:
  group: ai-review-${{ github.repository }}-${{ github.event.pull_request.number }}
  # Only a push makes a running review useless. After a label or an edit, the next run finds that it has nothing to do.
  cancel-in-progress: ${{ github.event.action == 'synchronize' }}
jobs:
  review:
    # No "if" here: GitHub counts a job that was skipped as passed. The action skips drafts itself.
    runs-on: ubuntu-latest
    timeout-minutes: 30 # longer than the time limit of any profile
    permissions:
      contents: read
      pull-requests: write # publishes the review
    steps:
      - uses: dipjyotimetia/deep-review@FULL_COMMIT_SHA
        with:
          github-token: ${{ github.token }}
          anthropic-api-key: ${{ secrets.ANTHROPIC_API_KEY }}
```

**Public repositories:** GitHub [blocks `pull_request_target` there by default](https://docs.github.com/en/actions/reference/security/securely-using-pull_request_target#default-policy-for-pull_request_target), and the run ends with "Startup failure". Either allow the event in an Actions policy, or use `on: pull_request` instead. With `pull_request`, forks and Dependabot get no secrets, so only branches of the repository itself are reviewed, and the workflow file comes from the pull request. [This repository's own workflow](.github/workflows/self-review.yml) does that.

Pin the action to the full commit SHA of a [release](https://github.com/dipjyotimetia/deep-review/releases), which its notes name. `main` does not work, because the bundle is only part of releases. Do not add a checkout of the pull request to this job: `pull_request_target` has access to secrets, and Deep Review reads the code as git objects without checking it out.

After a push, the review waits `review.settle-seconds` (10 by default) for the next one, so that several pushes in a row cost one review.

Pull requests from forks are reviewed after a maintainer adds the `ai-review-approved` label. The label stays valid for later pushes, so the most a fork can cost you is the budget per push.

## Let it block a merge

The action fails when

- a critical finding is open, also an unconfirmed one or one from an earlier review, or
- the current commit was not reviewed completely: a file could not be read, the budget or the time ran out, a fork has no label, or there is no key.

A red check alone blocks nothing. Make the job `review` a required status check in a [ruleset](https://docs.github.com/en/repositories/configuring-branches-and-merges-in-your-repository/managing-rulesets/available-rules-for-rulesets#require-status-checks-to-pass-before-merging) for your main branch. A merge queue needs more than that, because this action does not run for `merge_group` events.

A finding is closed when a later review finds it fixed, when somebody with access replies "not a bug" or "won't fix", or when the thread is resolved. A pull request's author who has no access to the repository cannot close a serious finding by resolving it. After a reply, use "Re-run jobs" or push. Both take the reply into account, and a finished review is not repeated for it.

```yaml
gate:
  fail-on: critical        # critical, high or off
  require-complete: true   # false lets incomplete reviews pass
```

Pull requests from Dependabot do not get Actions secrets, so without a [Dependabot secret](https://docs.github.com/en/code-security/dependabot/troubleshooting-dependabot/troubleshooting-dependabot-on-github-actions) of the same name they stay red. Drafts, closed pull requests and forks with `external-forks: disabled` pass.

No reviewer finds everything, this one included. The gate makes sure that what was found or not read cannot be overlooked. It says nothing about defects that no model noticed.

## Configure it

Optional, in `.github/ai-review.yml`. It is always read from the target branch, so a pull request cannot change its own review. Every key has a default, and unknown keys are errors.

```yaml
version: 1
review:
  profile: balanced          # economy ($0.25), balanced ($2) or deep ($10) per review at most
  max-inline-comments: 10
budget:
  max-cost-usd: 1
categories:
  performance: false
paths:
  exclude: ["**/*.lock", "**/generated/**"]
```

[`schemas/config.schema.json`](schemas/config.schema.json) lists everything. `AGENTS.md`, `CLAUDE.md`, `CONTRIBUTING.md` and `.github/review-rules.md` are used as project conventions when they exist.

Outputs: `status` (`complete`, `partial`, `skipped`, `failed` or `stale`), `gate` (`passed` or `failed`), `findings`, `cost-usd`, `report-path`, `sarif-path` and `reproduction-plan-path`. The JSON report has every decision and no source code.

## Choose a provider

Set `models.provider` in the configuration, or the action's `provider` input.

| Provider | Credentials | Default models (small, strong, top) |
|---|---|---|
| `anthropic` (default) | `anthropic-api-key` | `claude-haiku-5-5`, `claude-sonnet-5-6`, `claude-opus-5-6` |
| `openai` | `openai-api-key` | `gpt-6-luna`, `gpt-6.2-sol`, `gpt-6.3-astra` |
| `gemini` | `gemini-api-key` | `gemini-3.5-flash-lite`, `gemini-3.8-flash`, `gemini-4-argon` |
| `openai-compatible` | `openai-compatible-api-key`, if the server wants one | none, set `base-url` and every `model` |
| `claude-code`, `codex`, `copilot` | a subscription, see [docs/subscriptions.md](docs/subscriptions.md) | see there |

The small model does the bulk of the work: it looks for defects, argues against them and writes the walkthrough. The strong model judges every finding and reads high-risk code itself, with its context. With `review.strong-reader: all`, the default, it also reads the other changes outside of tests, many to a call. The top model only gives the second opinion on critical findings, and with `profile: deep` on high ones too. It is also asked before a critical finding or a serious security finding is dropped or its comment closed. `economy` does without the extra reading and the second opinions. It needs a budget of at least $2, which `balanced` and `deep` have. In a smaller one the strong model does this, because the largest model's worst case would not fit and the finding would be lost.

`claude-opus-5-6` is not available to organizations with zero data retention. Set `models.escalation.model` to `claude-opus-5-5` there.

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

**One summary that stays true.** There is one summary comment for each pull request. It names the commit it is about and lists every finding that is still open, with links, also those of earlier reviews. While the next review runs, and after one that broke, it says at the top that it is about an older commit.

**Ask when it cannot tell.** When the judges disagree about a critical defect or a serious security hole, or one of them cannot decide, it becomes an "Unconfirmed" comment that says what is in doubt. There are at most three (`publication.max-unconfirmed`), and the summary lists the rest. They are not part of the SARIF file.

**Notice committed credentials.** Keys and tokens in the formats of ten vendors are found by a rule and need no model, which only ever sees `[REDACTED]`. The comment never repeats the value.

**Close what was fixed.** After a push, open findings whose code changed are checked again. Two models have to agree before a critical or serious security finding counts as fixed. Fixed ones get a note in the comment. GitHub only lets the workflow token resolve the thread as well if the job has `contents: write`. That is a lot of permission for a small convenience, so the example above leaves it out.

**Explain the change.** A pull request that is long or spread over several files gets a walkthrough in its [Artifacts tab](https://docs.github.com/en/pull-requests/how-tos/review-pull-requests/adding-artifacts-to-a-pull-request): what changes, a diagram of how the parts fit together, and where to look in which order, with links to the code. Small changes and changes that explain themselves do not get one. It is one more call to the small model, paid from what the review left of its budget, and every push replaces it with a new version. It is written by a model and not verified like a finding. `publication.walkthrough` can be `auto` (the default), `always` or `off`.

Artifacts are in public preview. To see the tab, turn on "Pull Request Artifacts" under Feature preview in your GitHub profile menu. The permissions above are enough to publish. Where GitHub does not offer artifacts, the review goes on without one.

**Go on where it stopped.** If the budget runs out, the summary says so, and the next run (a push, or "Re-run jobs") only reviews what is left. What the judge turned down is remembered as long as the code stays the same.

**Say what it did not read.** The summary lists changed files that nobody reviewed, and puts those first that can hide something: committed build output, vendored code, submodules, links, programs, archives, new code under a path for generated files, and lockfiles that changed without their manifest. Source files that cannot be read as text make the review incomplete.

**Listen to replies.** Reply to a comment, and the next review acts on it. This needs no command:

| Reply | What happens |
|---|---|
| "Won't fix", "accepted risk" | Closed. It is not checked or reported again |
| "False positive", "by design", "not a bug" | The same, and counted as a mistake of the reviewer |
| A reason, such as "the caller checks for null" | The judge reads it next to the code. If the code proves it, the finding is withdrawn. If not, the comment says why it stays open |

Start the reply with those words. Only owners, members and collaborators count, and GitHub does not always show the workflow that somebody is a member of the organisation when they keep that private. Replies are read when a review runs, so after the next push or "Re-run jobs". `review.read-replies: false` turns this off.

When people turn down the same kind of finding again and again, in more than one pull request, the summary suggests adding a line to `.github/review-rules.md`. It never hides findings by itself.

**Debug a run.** "Re-run jobs" with "Enable debug logging" shows every stage and model call, without changing the configuration. `observability.log-level: debug` does the same for every run. The log holds locations, counts and decisions, never source code or prompts.

**Keep the report.** It has every decision, also about findings that were not published, and it is what you need to tune the limits. Give the step `id: review` and add:

```yaml
      - if: always() && steps.review.outputs.report-path != ''
        uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2
        with:
          name: deep-review-report
          path: ${{ steps.review.outputs.report-path }}
```

On a public repository, anyone can download it.

**Code scanning.** The `sarif-path` output holds the verified findings. Give the step `id: review` and the job `security-events: write`:

```yaml
      - if: ${{ !cancelled() && steps.review.outputs.sarif-path != '' }} # also when the gate fails
        uses: github/codeql-action/upload-sarif@536ab0cf61cdc964bbc218ac93b5274e7c297b2c # v4.39.7
        with:
          sarif_file: ${{ steps.review.outputs.sarif-path }}
          ref: refs/pull/${{ github.event.pull_request.number }}/head
          sha: ${{ github.event.pull_request.head.sha }}
```

**Results of other linters.** Tools that need a build, such as CodeQL, clippy or golangci-lint, can run in a job of their own without secrets. Pass their SARIF files in `sarif-files`. Results on changed lines are judged like any other finding, the worst first.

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
| Hypotheses | The small model reviews everything. The strong one reads the code as well, without the author's description of it. One more pass compares changes in different files. Static rules add their own, some of them with type information for TypeScript. |
| Verification | Made-up IDs, quotes, symbols and positions are rejected without a model call. |
| Judgement | The strong model tries to disprove each finding. Findings about the same code are judged together. The judge can ask for definitions, callers, settings and old code up to twice. Critical findings need a second acceptance. |
| Policy | Mandatory gates, then a weighted score, then limits per file and per review. What is serious and not settled becomes a question. |
| Walkthrough | For changes that need it, the small model explains the change. Places it cites have to be real. |
| Publication | Existing comments are read before anything is posted, also after a timeout. |
| Gate | The check fails while something critical is open or part of the change was not read. |

[docs/architecture.md](docs/architecture.md) has the details, and [docs/threat-model.md](docs/threat-model.md) covers security.

Go, TypeScript, JavaScript, Python, Rust and Java are parsed with bundled grammars. Protobuf, Terraform, C#, Kotlin, Swift, Scala, PHP and GraphQL use simpler block detection. Everything else is reviewed by diff section.

## Evaluation

```sh
bun run eval --provider scripted                      # free: checks the pipeline's decisions
bun run eval --provider anthropic                     # real models, costs money
bun run eval --provider anthropic --experiment all    # what is each stage worth?
bun run eval --provider anthropic --min-surfaced 90   # fail when fewer serious defects reach a person
bun src/cli.ts replay --repo ../some-repo --limit 30  # free: is the budget large enough for changes like yours?
bun src/cli.ts import --format reviewbench --input ReviewBench --output evals/reviewbench --limit 20
```

Scripted results always look perfect, because the replies are written in advance. They show that the gates work, not that the models find bugs. The 34 bundled cases are a smoke test. With real models, look at how many critical and high-severity defects a person gets to see, and at which step the others were lost. A quality claim needs a larger, human-reviewed dataset: see [evals/README.md](evals/README.md).

## Cost

The limit is enforced before every request: the worst case is reserved first, and a request that does not fit is not sent. A timeout counts as spent. If the budget runs out, the review is reported as incomplete. On 93 commits of four open source projects (gin, hono, requests and ripgrep), with stand-in replies of a realistic size, `balanced` finished all of them and cost $0.08 on average and $0.48 at most. Version 0.1, whose strong model read less, cost $0.05 on average for the same commits. Real replies can be longer. `replay` tells you the same for your repository. Changes too large for the limits are reviewed riskiest code first, and the summary says how much was covered. For those, raise `max-cost-usd`. `max-model-calls` grows with it, unless you set it yourself. `timeout-seconds` does not, so raise it too if the summary says that the review ran out of time, and keep the workflow's `timeout-minutes` above it. About 60% of the calls go to finding defects, and the rest is kept for judging them. Keep a spending limit in your provider's console as well, because only the provider knows the final bill. Subscriptions are counted at API prices where there is one, so the limit still holds back runaway use. 

| Profile | Limit with an API key | Limit when a plan covers every role | Time limit |
|---|---|---|---|
| `economy` | $0.25 | $1 | 4 minutes |
| `balanced` | $2 | $5 | 10 minutes |
| `deep` | $10 | $25 | 25 minutes |

These are upper limits and not what a review usually costs. They follow what [other tools charge for a review](docs/architecture.md#decisions).

**Time.** With replies that take as long as those of real models usually do, a change of 543 lines in 23 files took 108 seconds until its findings and the summary were published, down from 132 in version 0.1. The walkthrough adds about 12 seconds and nothing waits for it. The models are almost all of it, so what helps is `max-concurrency: 16` (87 seconds) if your provider's rate limits allow it, and `strong-reader: high-risk`. After a push, `settle-seconds` comes on top.
