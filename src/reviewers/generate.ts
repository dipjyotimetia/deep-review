import generatorPrompt from "../../prompts/generator.md" with { type: "text" };
import overviewPrompt from "../../prompts/overview.md" with { type: "text" };
import { HIGH_RISK } from "../analysis/risk.ts";
import type { Config, Profile } from "../config/schema.ts";
import {
  GenerationSchema,
  type Candidate,
  type Category,
  type ChangeUnit,
  type Evidence,
  type GeneratedFinding,
} from "../contracts.ts";
import { evidenceTokens } from "../evidence/store.ts";
import type { ModelGateway } from "../models/gateway.ts";
import { roleSettings } from "../models/provider.ts";
import type { EvidenceBundle } from "../retrieval/retriever.ts";
import { redactSecrets, revealInvisible } from "../security/text.ts";
import { LENSES, packsFor } from "./packs.ts";
import type { EvidenceRenderer } from "./prompt.ts";

export interface WorkPackage {
  units: ChangeUnit[];
  evidence: Evidence[];
  highRisk: boolean;
  risk: number;
}

const PASSES: Record<Profile, number> = { economy: 1, balanced: 2, deep: 3 };

/** Riskiest first, so that whatever does not fit matters least. */
export const byRisk = (a: ChangeUnit, b: ChangeUnit): number =>
  b.riskScore - a.riskScore || a.path.localeCompare(b.path);

/** Puts units together until the package is full. High-risk units are kept apart, because they are read twice. */
export function packageUnits(
  units: ChangeUnit[],
  bundles: Map<string, EvidenceBundle>,
  maxTokens: number,
): WorkPackage[] {
  const packages: (WorkPackage & { tokens: number })[] = [];
  const ordered = [...units].sort(byRisk);
  for (const unit of ordered) {
    const bundle = bundles.get(unit.id);
    if (!bundle || bundle.change.length === 0) continue;
    const highRisk = unit.riskScore >= HIGH_RISK;
    const items = [...bundle.change, ...bundle.context];
    const cost = (into: Evidence[]) =>
      items.filter((e) => !into.includes(e)).reduce((n, e) => n + evidenceTokens(e), 0);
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
  /** Another pass over the same package follows. */
  cachePackage: boolean;
}

/** Kinds of defects that only show when two files are compared. */
export const OVERVIEW_CATEGORIES: Category[] = ["correctness", "api-compatibility", "data-integrity", "reliability"];

/** The changes alone, in the given order, as many as fit. */
export function changesOf(units: ChangeUnit[], bundles: Map<string, EvidenceBundle>, maxTokens: number): WorkPackage {
  const pkg: WorkPackage = { units: [], evidence: [], highRisk: false, risk: 0 };
  let budget = maxTokens;
  for (const unit of units) {
    const change = bundles.get(unit.id)?.change ?? [];
    if (change.length === 0) continue;
    const items = change.filter((e) => !pkg.evidence.includes(e));
    const cost = items.reduce((n, e) => n + evidenceTokens(e), 0);
    if (cost > budget) continue;
    budget -= cost;
    pkg.units.push(unit);
    pkg.evidence.push(...items);
  }
  return pkg;
}

/** For the pass that compares files. Null when all changes come from one. */
export function overviewOf(
  units: ChangeUnit[],
  bundles: Map<string, EvidenceBundle>,
  maxTokens: number,
): WorkPackage | null {
  const pkg = changesOf(units, bundles, maxTokens);
  return new Set(pkg.units.map((u) => u.path)).size > 1 ? pkg : null;
}

/**
 * Description, list of changes and evidence. The description can be left out: "safe refactoring, no change in
 * behaviour" makes a model miss defects that it finds without it.
 */
export function material(
  pkg: WorkPackage,
  ctx: Pick<GenerationContext, "renderer" | "pullRequest">,
  withDescription = true,
): string {
  const description = redactSecrets(revealInvisible(`${ctx.pullRequest.title}\n\n${ctx.pullRequest.body}`)).slice(
    0,
    2000,
  );
  const changes = pkg.units
    .map(
      (u) =>
        `- ${u.path}${u.symbol ? ` ${u.symbol}` : ""}: ${u.changeType}${u.riskFactors.length ? ` (${u.riskFactors.join(", ")})` : ""}`,
    )
    .join("\n");
  return ctx.renderer.untrusted(
    `${withDescription ? `Pull request description:\n${description}\n\n` : ""}Changed code:\n${revealInvisible(changes)}\n\n${ctx.renderer.render(pkg.evidence)}`,
  );
}

/** One look at all changes together. It is told to leave alone what the other passes can see. */
export async function compareChanges(
  pkg: WorkPackage,
  categories: Category[],
  ctx: GenerationContext,
): Promise<Omit<Candidate, "id">[]> {
  const reply = await ctx.gateway.call(
    {
      task: "overview",
      ...roleSettings(ctx.config.models.generator),
      system: systemPrompt(ctx.rulesText),
      cacheSystem: ctx.cacheSystem,
      user: `${material(pkg, ctx)}\n\n${overviewPrompt.trim()}\n\nUse only these categories: ${categories.join(", ")}.`,
      schema: GenerationSchema,
    },
    "discovery",
  );
  return reply.findings.map((f) => toCandidate(f, pkg));
}

export async function generateFindings(
  pkg: WorkPackage,
  categories: Category[],
  role: "generator" | "direct-reviewer",
  ctx: GenerationContext,
): Promise<Omit<Candidate, "id">[]> {
  const packs = packsFor(pkg.units, pkg.evidence.map((e) => e.content).join("\n"));
  const shared = [
    material(pkg, ctx, role === "generator"),
    packs.length > 0
      ? `Known failure patterns for this code:\n\n${packs.map((p) => `${p.name}:\n${p.text.trim()}`).join("\n\n")}`
      : "",
  ]
    .filter(Boolean)
    .join("\n\n");
  const task = [
    `In this pass, look only for these kinds of defects:\n${categories.map((c) => `- ${LENSES[c]}`).join("\n")}`,
    `Use only these categories: ${categories.join(", ")}.`,
  ].join("\n\n");

  const reply = await ctx.gateway.call(
    {
      task: role === "generator" ? "generate" : "direct-review",
      ...roleSettings(ctx.config.models[role]),
      system: systemPrompt(ctx.rulesText),
      cacheSystem: ctx.cacheSystem,
      ...(ctx.cachePackage ? { sharedPrefix: shared.length } : {}),
      user: `${shared}\n\n${task}`,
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
