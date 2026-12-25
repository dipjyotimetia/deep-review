import matchPrompt from "../../prompts/match.md" with { type: "text" };
import * as z from "zod/v4";
import { BudgetController } from "../budget/controller.ts";
import { PriceTable } from "../budget/pricing.ts";
import type { Config } from "../config/schema.ts";
import { ModelGateway } from "../models/gateway.ts";
import { roleSettings, type ModelProvider } from "../models/provider.ts";
import { untrusted } from "../reviewers/prompt.ts";
import { Telemetry } from "../telemetry/telemetry.ts";

const MatchSchema = z.object({ matches: z.array(z.object({ comment: z.int(), defect: z.int() })) });

/** Pairs of indexes: comment and the defect it describes. */
export type Matcher = (comments: string[], defects: string[], signal: AbortSignal) => Promise<Map<number, number>>;

/**
 * For reference defects that are only described in words. The model that compares should not be the one that is
 * being measured. What it costs is not part of a review's cost.
 */
export function modelMatcher(provider: ModelProvider, config: Config): Matcher {
  return async (comments, defects, signal) => {
    if (comments.length === 0 || defects.length === 0) return new Map();
    const micros = 1_000_000;
    const budget = new BudgetController({
      maxCostMicros: micros,
      discoveryCostMicros: micros,
      maxModelCalls: 4,
      maxEscalations: 0,
      maxConcurrentCalls: 1,
    });
    const gateway = new ModelGateway(
      provider,
      budget,
      new PriceTable(config.models.pricing),
      new Telemetry("error"),
      signal,
    );
    const list = (items: string[]) => items.map((text, i) => `[${i}] ${text}`).join("\n\n");
    const reply = await gateway.call(
      {
        task: "match",
        ...roleSettings(config.models.judge),
        system: matchPrompt,
        cacheSystem: false,
        user: untrusted(`Comments:\n${list(comments)}\n\nConfirmed defects:\n${list(defects)}`),
        schema: MatchSchema,
      },
      "judgement",
    );
    const out = new Map<number, number>();
    for (const { comment, defect } of reply.matches) {
      if (comments[comment] === undefined || defects[defect] === undefined) continue;
      if (!out.has(comment) && ![...out.values()].includes(defect)) out.set(comment, defect);
    }
    return out;
  };
}
