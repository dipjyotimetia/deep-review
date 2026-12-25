# Use a subscription instead of an API key

Deep Review can run the vendor's own command line tool, which signs in with your plan. You install the tool and give it its sign-in in your workflow. Deep Review never reads, stores or forwards that sign-in.

API keys are the better choice for a team. Vendors recommend them for automation, they are faster, and they do not share a limit with your own daily use. Check the current terms before you rely on a plan. The rules below are as of December 2026.

| Provider | Plan | What the vendor allows |
|---|---|---|
| `claude-code` | Claude | Your own ordinary use, with your own plan and the unmodified tool. Not for serving other people. [Terms](https://code.claude.com/docs/en/legal-and-compliance) |
| `codex` | ChatGPT | Trusted private automation. **Not for public repositories**, so Deep Review skips the review there. [Guide](https://learn.chatgpt.com/docs/auth/ci-cd-auth) |
| `copilot` | GitHub Copilot | Made for GitHub Actions. [Guide](https://docs.github.com/en/copilot/how-tos/copilot-cli/use-copilot-cli-in-actions) |

The defaults use many small requests. `profile: economy` uses less of a plan, but its limit can run out in a larger change. The summary then says that the review is incomplete.

## GitHub Copilot

```yaml
permissions:
  contents: read
  pull-requests: write
  copilot-requests: write
steps:
  - run: npm install --global @github/copilot@1.0.129
  - uses: dipjyotimetia/deep-review@FULL_COMMIT_SHA
    with:
      github-token: ${{ github.token }}
      provider: copilot
    env:
      COPILOT_GITHUB_TOKEN: ${{ github.token }}
```

An organization has to allow the Copilot command line tool to be billed to it. In a personal repository the owner's plan is used.

## Claude

Run `claude setup-token` on your own machine and save the result as the secret `CLAUDE_CODE_OAUTH_TOKEN`.

```yaml
steps:
  - run: npm install --global @anthropic-ai/claude-code@2.1.358
  - uses: dipjyotimetia/deep-review@FULL_COMMIT_SHA
    with:
      github-token: ${{ github.token }}
      provider: claude-code
    env:
      CLAUDE_CODE_OAUTH_TOKEN: ${{ secrets.CLAUDE_CODE_OAUTH_TOKEN }}
```

[This repository](../.github/workflows/self-review.yml) reviews its owner's pull requests this way.

## ChatGPT

Codex keeps its sign-in in a file that it renews while it runs, so the file has to survive between runs. That takes a self-hosted runner that only runs trusted code from a private repository, with `codex login` done once in a permanent directory. Never let two jobs use the same directory at the same time.

```yaml
runs-on: [self-hosted, codex]
concurrency: codex-sign-in
steps:
  - uses: dipjyotimetia/deep-review@FULL_COMMIT_SHA
    with:
      github-token: ${{ github.token }}
      provider: codex
    env:
      CODEX_HOME: /home/runner/.codex-review
```

## What is different

- The report shows plan usage at API prices, separate from money spent. The budget limits both together.
- When a plan covers every role, a review may use $1 worth with `economy`, $5 with `balanced` and $25 with `deep`, instead of $0.25, $2 and $10. Set `max-cost-usd` if that takes too much of your plan. As soon as one role uses an API key, the lower limits apply, because that part is billed.
- Copilot does not report how long a prompt was, so that part is an estimate.
- Each command has its own instructions, which are added to every prompt. Codex adds the most, about 12,000 tokens.
- On your own machine, `bun src/cli.ts review --local --provider claude-code` uses the sign-in that the command already has.
