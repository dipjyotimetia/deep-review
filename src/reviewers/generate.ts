import generatorPrompt from "../../prompts/generator.md" with { type: "text" };
import { HIGH_RISK } from "../analysis/risk.ts";
import type { Config, Profile } from "../config/schema.ts";
import { GenerationSchema, type Candidate, type Category, type ChangeUnit, type Evidence, type GeneratedFinding } from "../contracts.ts";
import { estimateTokens } from "../evidence/store.ts";
import type { ModelGateway } from "../models/gateway.ts";
import type { EvidenceBundle } from "../retrieval/retriever.ts";
import { redactSecrets, revealInvisible } from "../security/text.ts";
import { LENSES, packsFor } from "./packs.ts";
import { untrusted, type EvidenceRenderer } from "./prompt.ts";

export interface WorkPackage {
  units: ChangeUnit[];
  evidence: Evidence[];
  highRisk: boolean;
  risk: number;
}

const PASSES: Record<Profile, number> = { economy: 1, balanced: 2, deep: 3 };

/** Puts units together until the package is full. High-risk units are kept apart, because they are read twice. */
export function packageUnits(units: ChangeUnit[], bundles: Map<string, EvidenceBundle>, maxTokens: number): WorkPackage[] {
  const packages: (WorkPackage & { tokens: number })[] = [];
  const ordered = [...units].sort((a, b) => b.riskScore - a.riskScore || a.path.localeCompare(b.path));
  for (const unit of ordered) {
    const bundle = bundles.get(unit.id);
    if (!bundle || bundle.change.length === 0) continue;
    const highRisk = unit.riskScore >= HIGH_RISK;
    const items = [...bundle.change, ...bundle.context];
    const cost = (into: Evidence[]) => items.filter((e) => !into.includes(e)).reduce((n, e) => n + estimateTokens(e.content), 0);
    const target = packages.find((p) => p.highRisk === highRisk && p.tokens + cost(p.evidence) <= maxTokens);
    if (target) {
      target.tokens += cost(target.evidence);
      target.units.push(unit);
      target.evidence.push(...items.filter((e) => !target.evidence.includes(e)));
    } else {
      packages.push({ units: [unit], evidence: items, highRisk, risk: unit.riskScore, tokens: cost([]) });
    }
  }
  return packages;
}

/** Categories for each call on a package. Few categories never justify a second call. */
export function planPasses(pkg: WorkPackage, config: Config): Category[][] {
  const wanted = [...new Set(pkg.units.flatMap((u) => u.categories))].filter((c) => config.categories[c]);
  if (wanted.length === 0) return [];
  const passes = Math.min(PASSES[config.review.profile], Math.ceil(wanted.length / 3));
  return Array.from({ length: passes }, (_, i) => wanted.filter((_, j) => j % passes === i));
}

export function systemPrompt(rulesText: string): string {
  if (!rulesText) return generatorPrompt;
  return `${generatorPrompt}\n## Repository conventions\n\nThese come from the target branch.\n\n${rulesText}`;
}

export interface GenerationContext {
  gateway: ModelGateway;
  renderer: EvidenceRenderer;
  config: Config;
  rulesText: string;
  pullRequest: { title: string; body: string };
  cacheSystem: boolean;
}

export async function generateFindings(
  pkg: WorkPackage,
  categories: Category[],
  role: "generator" | "direct-reviewer",
  ctx: GenerationContext,
): Promise<Omit<Candidate, "id">[]> {
  const settings = ctx.config.models[role];
  const code = pkg.evidence.map((e) => e.content).join("\n");
  const packs = packsFor(pkg.units, code);
  const description = redactSecrets(revealInvisible(`${ctx.pullRequest.title}\n\n${ctx.pullRequest.body}`)).slice(0, 2000);
  const changes = pkg.units
    .map((u) => `- ${u.path}${u.symbol ? ` ${u.symbol}` : ""}: ${u.changeType}${u.riskFactors.length ? ` (${u.riskFactors.join(", ")})` : ""}`)
    .join("\n");

  const user = [
    untrusted(`Pull request description:\n${description}\n\nChanged code:\n${revealInvisible(changes)}\n\n${ctx.renderer.render(pkg.evidence)}`),
    packs.length > 0 ? `Known failure patterns for this code:\n\n${packs.map((p) => `${p.name}:\n${p.text.trim()}`).join("\n\n")}` : "",
    `In this pass, look only for these kinds of defects:\n${categories.map((c) => `- ${LENSES[c]}`).join("\n")}`,
    `Use only these categories: ${categories.join(", ")}.`,
  ]
    .filter(Boolean)
    .join("\n\n");

  const reply = await ctx.gateway.call(
    {
      task: role === "generator" ? "generate" : "direct-review",
      model: settings.model,
      effort: settings.effort,
      maxOutputTokens: settings["max-output-tokens"],
      system: systemPrompt(ctx.rulesText),
      cacheSystem: ctx.cacheSystem,
      user,
      schema: GenerationSchema,
    },
    "discovery",
  );
  return reply.findings.map((f) => toCandidate(f, pkg));
}

function toCandidate(f: GeneratedFinding, pkg: WorkPackage): Omit<Candidate, "id"> {
  const anchor = pkg.evidence.find((e) => e.id === f.anchor_evidence_id);
  // Several units can share one evidence item, for example two methods shown as one class.
  const owner =
    pkg.units.find((u) => anchor && overlaps(u, anchor) && ownsQuote(u, f.anchor_quote)) ??
    pkg.units.find((u) => anchor && overlaps(u, anchor)) ??
    pkg.units[0]!;
  return {
    origin: "llm",
    deterministicProof: false,
    unitId: owner.id,
    category: f.category,
    severity: f.severity,
    title: f.title,
    claim: f.claim,
    triggerCondition: f.trigger_condition,
    impact: f.impact,
    rootCause: f.root_cause,
    remediation: f.remediation,
    anchorEvidenceId: f.anchor_evidence_id,
    anchorQuote: f.anchor_quote,
    evidenceIds: [...new Set([f.anchor_evidence_id, ...f.evidence_ids])],
    symbols: f.symbols,
    assumptions: f.assumptions,
  };
}

function overlaps(u: ChangeUnit, e: Evidence): boolean {
  const ranges = e.revision === "head" ? u.newRanges : u.oldRanges;
  const path = e.revision === "head" ? u.path : u.oldPath;
  return path === e.path && ranges.some((r) => r.start <= e.endLine && r.end >= e.startLine);
}

const ownsQuote = (u: ChangeUnit, quote: string): boolean =>
  [...u.addedLines, ...u.removedLines].some((l) => l.trim() !== "" && l.trim() === quote.trim());
