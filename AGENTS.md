# Working on this repository

- `bun install --ignore-scripts`, then `bun run check` for types, tests and scripted evaluation.
- After changing anything in `src`, `prompts` or `rules`, run `bun run build && bun run schemas` and commit `dist` and `schemas`. CI compares them.
- Keep the invariants in `docs/architecture.md`. A change to one needs a reason in that file.
- Model access goes through `ModelGateway`. Do not call a provider directly.
- Text from a model or a pull request goes through `src/security/text.ts` before it reaches a comment.
- Do not log or report source code, prompts or credentials.
- When you change a gate, a score or a prompt, raise `POLICY_VERSION` in `src/version.ts` and add an evaluation case.
- A new static rule needs a test that shows it firing and one that shows the safe form. `proof: true` is only for matches that cannot be wrong.
