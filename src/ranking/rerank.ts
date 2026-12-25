import rerankerPrompt from "../../prompts/reranker.md" with { type: "text" };
import type { Config } from "../config/schema.ts";
import { RerankSchema, SEVERITY_RANK, type ApprovedFinding } from "../contracts.ts";
import type { ModelGateway } from "../models/gateway.ts";
import { roleSettings } from "../models/provider.ts";
import { untrusted } from "../reviewers/prompt.ts";

/**
 * Optional. It may change the order within a severity and drop duplicates in the same file.
 * Any other answer is ignored, and the deterministic order stands.
 */
export async function semanticRerank(
  findings: ApprovedFinding[],
  gateway: ModelGateway,
  config: Config,
): Promise<{ kept: ApprovedFinding[]; duplicates: ApprovedFinding[] }> {
  const reply = await gateway.call(
    {
      task: "rerank",
      ...roleSettings(config.models.reranker),
      system: rerankerPrompt,
      cacheSystem: false,
      user: untrusted(
        findings
          .map(
            (f) =>
              `${f.id} (${f.finalSeverity}, ${f.anchor.path}:${f.anchor.line})\nTitle: ${f.title}\nClaim: ${f.claim}\nRoot cause: ${f.rootCause}`,
          )
          .join("\n\n"),
      ),
      schema: RerankSchema,
    },
    "judgement",
  );
  return applyRerank(findings, reply);
}

export function applyRerank(
  findings: ApprovedFinding[],
  reply: { ordered_ids: string[]; duplicates: { id: string; duplicate_of: string }[] },
): { kept: ApprovedFinding[]; duplicates: ApprovedFinding[] } {
  const byId = new Map(findings.map((f) => [f.id, f]));
  const isPermutation =
    reply.ordered_ids.length === byId.size &&
    new Set(reply.ordered_ids).size === byId.size &&
    reply.ordered_ids.every((id) => byId.has(id));
  if (!isPermutation) return { kept: findings, duplicates: [] };

  const position = new Map(reply.ordered_ids.map((id, i) => [id, i]));
  const dropped = new Set<string>();
  for (const { id, duplicate_of } of reply.duplicates) {
    const a = byId.get(id);
    const b = byId.get(duplicate_of);
    if (!a || !b || a === b || dropped.has(duplicate_of) || a.anchor.path !== b.anchor.path) continue;
    // Never lose the more severe of the two.
    if (SEVERITY_RANK[a.finalSeverity] > SEVERITY_RANK[b.finalSeverity]) continue;
    dropped.add(id);
  }
  const kept = findings
    .filter((f) => !dropped.has(f.id))
    .sort(
      (a, b) =>
        SEVERITY_RANK[b.finalSeverity] - SEVERITY_RANK[a.finalSeverity] || position.get(a.id)! - position.get(b.id)!,
    );
  return { kept, duplicates: findings.filter((f) => dropped.has(f.id)) };
}
