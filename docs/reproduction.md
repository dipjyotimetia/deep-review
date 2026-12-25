# Reproduce defects in a sandbox

For findings of high severity, the judge model can write a test. A separate job runs it against the code before and after the pull request. If the test passes before and fails after, twice each, the comment gets a note with the test.

It never adds or removes a finding. A defect in new code cannot be shown this way, because the test needs something to pass on.

## Configure it

In `.github/ai-review.yml` on the target branch:

```yaml
reproduction:
  enabled: true
  image: ghcr.io/your-org/your-tests@sha256:...
  command: [bun, test, "./{test}"]
  test-path: tests/deep-review-{id}.test.ts
```

There is no network in the sandbox, so the image must hold the runtime and every dependency. The repository is mounted read-only at `/work`, and only `/tmp` can be written. For Node and Bun, installing the dependencies to `/node_modules` in the image makes them visible from `/work`. For a private image, log in to its registry in a step before the action.

## Workflow

Three jobs, so that no job has both credentials and code that runs:

```yaml
permissions: {}
jobs:
  review:
    runs-on: ubuntu-latest
    timeout-minutes: 30
    permissions: { contents: read, pull-requests: write }
    outputs:
      plan: ${{ steps.review.outputs.reproduction-plan-path }}
    steps:
      - id: review
        uses: dipjyotimetia/deep-review@FULL_COMMIT_SHA
        with:
          github-token: ${{ github.token }}
          anthropic-api-key: ${{ secrets.ANTHROPIC_API_KEY }}
      # The review job fails when something critical is open, and that is when this matters most.
      - if: ${{ !cancelled() && steps.review.outputs.reproduction-plan-path != '' }}
        uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2
        with:
          name: reproduction-plan
          path: ${{ steps.review.outputs.reproduction-plan-path }}
          retention-days: 1

  reproduce:
    needs: review
    if: ${{ !cancelled() && needs.review.outputs.plan != '' }}
    runs-on: ubuntu-latest
    timeout-minutes: 15
    permissions: { contents: read }
    steps:
      - uses: actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333 # v8.0.2
        with: { name: reproduction-plan, path: plan }
      - id: run
        uses: dipjyotimetia/deep-review/reproduce@FULL_COMMIT_SHA
        with:
          github-token: ${{ github.token }}
          plan-path: ${{ github.workspace }}/plan/deep-review-plan.json
      - uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2
        with:
          name: reproduction-results
          path: ${{ steps.run.outputs.results-path }}
          retention-days: 1

  confirm:
    needs: reproduce
    if: ${{ !cancelled() && needs.reproduce.result == 'success' }}
    runs-on: ubuntu-latest
    timeout-minutes: 5
    permissions: { contents: read, pull-requests: write }
    steps:
      - uses: actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333 # v8.0.2
        with: { name: reproduction-plan, path: plan }
      - uses: actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333 # v8.0.2
        with: { name: reproduction-results, path: results }
      - uses: dipjyotimetia/deep-review/confirm@FULL_COMMIT_SHA
        with:
          github-token: ${{ github.token }}
          plan-path: ${{ github.workspace }}/plan/deep-review-plan.json
          results-path: ${{ github.workspace }}/results/deep-review-results.json
```

## Limits of the sandbox

The container has no network, no credentials, no capabilities, no root user, and limits for memory, processors, processes and time. It still shares the kernel with the machine it runs on. Use GitHub's hosted runners, which are thrown away after the job, and never a self-hosted one. If you review pull requests from strangers, decide whether that is enough for you before you turn this on.

Tests are kept as an artifact for a day and shown in the comment. Everyone who can read the repository can read them.
