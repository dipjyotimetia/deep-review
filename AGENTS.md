# Working on this repository

- `bun install --ignore-scripts`, then `bun run check` for types, lint, formatting, tests and scripted evaluation. `bun run fmt` formats, and `bun run lint --fix` fixes what it can.
- After changing `src/config/schema.ts` or `src/contracts.ts`, run `bun run schemas` and commit `schemas`. CI compares them.
- `dist` is not committed. To release, raise `version` in `package.json`. After the merge, the Release workflow builds the bundle, adds it to a new tag and publishes the release.
- Keep the invariants in `docs/architecture.md`. A change to one needs a reason in that file.
- Model access goes through `ModelGateway`. Do not call a provider directly.
- Text from a model or a pull request goes through `src/security/text.ts` before it reaches a comment.
- Do not log or report source code, prompts or credentials.
- When you change a gate, a score or a prompt, raise `POLICY_VERSION` in `src/version.ts` and add an evaluation case.
- A new static rule needs a test that shows it firing and one that shows the safe form. `proof: true` is only for matches that cannot be wrong.
