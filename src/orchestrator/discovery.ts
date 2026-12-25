import type { Candidate, Category, ChangeUnit } from "../contracts.ts";
import type { ModelGateway } from "../models/gateway.ts";
import type { EvidenceBundle } from "../retrieval/retriever.ts";
import {
  compareChanges,
  generateFindings,
  overviewOf,
  OVERVIEW_CATEGORIES,
  packageUnits,
  planPasses,
  type GenerationContext,
  type WorkPackage,
} from "../reviewers/generate.ts";
import type { EvidenceRenderer } from "../reviewers/prompt.ts";
import { interruption, pool } from "./control.ts";
import type { Features, PipelineInput } from "./pipeline.ts";

/** Judging needs calls too, so discovery cannot use them all. */
const DISCOVERY_CALL_SHARE = 0.6;

export interface DiscoveryArgs {
  input: PipelineInput;
  features: Features;
  units: ChangeUnit[];
  bundles: Map<string, EvidenceBundle>;
  shown: Map<string, Set<string>>;
  gateway: ModelGateway;
  renderer: EvidenceRenderer;
  partial: Set<string>;
  collect: (found: Omit<Candidate, "id">[]) => void;
}

export interface Discovery {
  planned: number;
  succeeded: number;
  /** Units that a reviewer read once for every kind of defect. */
  reviewed: Set<string>;
  /** Units for which something that was planned did not happen. */
  unfinished: Set<string>;
}

interface Call {
  pkg: WorkPackage;
  categories: Category[];
  role: "generator" | "direct-reviewer" | "overview";
}

export async function discover(args: DiscoveryArgs): Promise<Discovery> {
  const { input, features, units, bundles, shown, partial } = args;
  const { config } = input;
  const maxTokens = config.context["max-tokens-per-unit"];
  const packages = packageUnits(units, bundles, maxTokens);
  const calls: Call[] = [];
  const pending = new Map<string, number>();
  const plan = (pkg: WorkPackage, categories: Category[], role: Call["role"]) => {
    calls.push({ pkg, categories, role });
    if (role === features.discovery) for (const u of pkg.units) pending.set(u.id, (pending.get(u.id) ?? 0) + 1);
  };
  const show = (pkg: WorkPackage) => {
    for (const u of pkg.units) for (const e of pkg.evidence) shown.get(u.id)?.add(e.id);
  };
  // Packages come riskiest first, and each is finished before the next. When a limit cuts the list, some code is
  // fully reviewed, instead of all of it being half reviewed.
  for (const [i, pkg] of packages.entries()) {
    show(pkg);
    const passes = planPasses(pkg, config);
    for (const categories of passes) plan(pkg, categories, features.discovery);
    // The strong model reads high-risk code itself. Otherwise a defect the cheap one misses would never reach the judge.
    const direct = features.directReview && features.discovery === "generator" && pkg.highRisk;
    if (direct && passes.length > 0) plan(pkg, passes.flat(), "direct-reviewer");
    if (i > 0 || !features.overview) continue;
    // Nobody who reads one package can see that it contradicts another.
    const overview =
      packages.length > 1
        ? overviewOf(
            packages.flatMap((p) => p.units),
            bundles,
            maxTokens,
          )
        : null;
    const categories = OVERVIEW_CATEGORIES.filter((c) => config.categories[c]);
    if (!overview || categories.length === 0) continue;
    show(overview);
    plan(overview, categories, "overview");
  }

  const limit = features.judge
    ? Math.max(1, Math.floor(config.budget["max-model-calls"] * DISCOVERY_CALL_SHARE))
    : config.budget["max-model-calls"];
  const allowed = calls.slice(0, limit);
  if (allowed.length < calls.length)
    partial.add(
      `the change needs more model calls than budget.max-model-calls allows (${config.budget["max-model-calls"]})`,
    );

  const reviewed = new Set<string>(units.filter((u) => !pending.has(u.id)).map((u) => u.id));
  const unfinished = new Set<string>(calls.slice(limit).flatMap((c) => c.pkg.units.map((u) => u.id)));
  let succeeded = 0;
  // Collected in plan order, so that the same replies always give the same finding IDs.
  const results: Omit<Candidate, "id">[][] = allowed.map(() => []);
  // Passes over one package share the start of their prompt. The first one has to finish before the others can read
  // it from the cache.
  const chains = [...Map.groupBy(allowed.entries(), ([, c]) => `${packages.indexOf(c.pkg)} ${c.role}`).values()];
  await pool(chains, config.budget["max-concurrency"], async (chain) => {
    for (const [i, call] of chain) {
      const model = call.role === "overview" ? "generator" : call.role;
      const ctx: GenerationContext = {
        gateway: args.gateway,
        renderer: args.renderer,
        config,
        rulesText: input.rulesText,
        pullRequest: input.pullRequest,
        cacheSystem: allowed.filter((c) => (c.role === "overview" ? "generator" : c.role) === model).length >= 3,
        cachePackage: chain.length > 1,
      };
      try {
        results[i] =
          call.role === "overview"
            ? await compareChanges(call.pkg, call.categories, ctx)
            : await generateFindings(call.pkg, call.categories, call.role, ctx);
        succeeded++;
        // A missing second look makes the review partial, but the code was still reviewed.
        if (call.role !== features.discovery) continue;
        for (const u of call.pkg.units) {
          const left = pending.get(u.id)! - 1;
          pending.set(u.id, left);
          if (left === 0) reviewed.add(u.id);
        }
      } catch (error) {
        const what = {
          generator: "part of the change",
          "direct-reviewer": "a direct review of high-risk code",
          overview: "the comparison between files",
        }[call.role];
        partial.add(`${what} was not completed: ${interruption(error, input.signal)}`);
        for (const u of call.pkg.units) unfinished.add(u.id);
      }
    }
  });
  for (const found of results) args.collect(found);
  return { planned: calls.length, succeeded, reviewed, unfinished };
}
