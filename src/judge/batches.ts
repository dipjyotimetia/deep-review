import { evidenceTokens } from "../evidence/store.ts";
import type { Evidence } from "../contracts.ts";
import { MAX_JUDGED_TOGETHER, MAX_PACKAGE_TOKENS, type JudgeCase } from "./judge.ts";

/** What a judge has to see for these findings, whatever else fits. */
const essentials = (cases: JudgeCase[]): Set<Evidence> =>
  new Set(
    cases.flatMap((c) => [
      ...c.bundle.change,
      ...c.bundle.context.filter((e) => c.candidate.evidenceIds.includes(e.id)),
    ]),
  );

/**
 * Findings about the same code share most of their evidence, which makes up most of a judge's prompt. Findings
 * about different code stay apart, so that the judge does not have to change its mind between them.
 */
export function batches(cases: JudgeCase[]): JudgeCase[][] {
  const out: JudgeCase[][] = [];
  const size = (group: JudgeCase[]) => [...essentials(group)].reduce((n, e) => n + evidenceTokens(e), 0);
  for (const c of cases) {
    const own = essentials([c]);
    const related = (group: JudgeCase[]) => {
      const shared = essentials(group);
      return (
        group.some((g) => g.candidate.anchor.path === c.candidate.anchor.path) || [...own].some((e) => shared.has(e))
      );
    };
    const home = out.find(
      (group) => group.length < MAX_JUDGED_TOGETHER && related(group) && size([...group, c]) <= MAX_PACKAGE_TOKENS,
    );
    if (home) home.push(c);
    else out.push([c]);
  }
  return out;
}
