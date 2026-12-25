import { markReproduced, knownFindings } from "../github/metadata.ts";
import type { GitHubPort } from "../github/port.ts";
import { redactSecrets, revealInvisible } from "../security/text.ts";
import { isReproduced, planDigest, type Plan, type Results } from "./contracts.ts";

/**
 * Adds the outcome to comments that are already there. The results come from a job that ran untrusted code, so
 * all they can do is confirm a finding that passed every other check. They cannot add, remove or change one.
 */
export async function confirmFindings(
  github: GitHubPort,
  plan: Plan,
  results: Results,
  bot: string,
): Promise<{ confirmed: number; reason: string }> {
  if (results.plan !== planDigest(plan)) return { confirmed: 0, reason: "the results belong to another plan" };
  const pr = await github.pullRequest();
  if (pr.state !== "open" || pr.headSha !== plan.headSha)
    return { confirmed: 0, reason: "the pull request has changed since" };
  const comments = await github.reviewComments();
  const known = knownFindings(comments, bot);
  let confirmed = 0;
  for (const test of plan.tests) {
    const result = results.results.filter((r) => r.fingerprint === test.fingerprint);
    const finding = known.find((k) => k.fingerprint === test.fingerprint && k.head === plan.headSha);
    if (result.length !== 1 || !isReproduced(result[0]!) || !finding) continue;
    const body = markReproduced(comments.find((c) => c.id === finding.commentId)!.body, note(test));
    if (!body) continue;
    await github.updateReviewComment(finding.commentId, body);
    confirmed++;
  }
  return { confirmed, reason: confirmed > 0 ? "" : "no test passed before the change and failed with it" };
}

function note({ path, content }: Plan["tests"][number]): string {
  const code = redactSecrets(revealInvisible(content)).trim();
  const fence = "`".repeat(Math.max(3, ...[...code.matchAll(/`+/g)].map((m) => m[0].length + 1)));
  return `**Reproduced.** A generated test passes before this change and fails with it.\n\n<details><summary>Test</summary>\n\n\`${path}\`\n\n${fence}\n${code}\n${fence}\n\n</details>`;
}
