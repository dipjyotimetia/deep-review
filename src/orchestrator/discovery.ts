import { isTestPath } from "../analysis/languages.ts";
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
  /** Units that the strong model read as well. */
  readTwice: Set<string>;
}

interface Call {
  pkg: WorkPackage;
  categories: Category[];
  role: "generator" | "direct-reviewer" | "overview";
  /** Done with what is left. Without it, the review is still complete. */
  extra?: boolean;
}

export async function discover(args: DiscoveryArgs): Promise<Discovery> {
  const { input, features, units, bundles, shown, partial } = args;
  const { config } = input;
  const maxTokens = config.context["max-tokens-per-unit"];
  const packages = packageUnits(units, bundles, maxTokens);
  const calls: Call[] = [];
  const pending = new Map<string, number>();
  const extras: Call[] = [];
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
    const direct = features.directReview && features.discovery === "generator" && passes.length > 0;
    if (direct && pkg.highRisk) plan(pkg, passes.flat(), "direct-reviewer");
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

  // No word gives away a check that is missing, so with money left the strong model reads the rest as well. It gets
  // the changes alone, many to a call: the small one has seen them with their context, and the judge can ask for more.
  if (features.directReview && features.discovery === "generator" && config.review["strong-reader"] === "all") {
    const rest = packages.filter((p) => !p.highRisk).flatMap((p) => p.units.filter((u) => !isTestPath(u.path)));
    const alone = new Map([...bundles].map(([id, b]) => [id, { ...b, context: [] }]));
    for (const pkg of packageUnits(rest, alone, maxTokens)) {
      const categories = planPasses(pkg, config).flat();
      if (categories.length === 0) continue;
      show(pkg);
      extras.push({ pkg, categories, role: "direct-reviewer", extra: true });
    }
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
  allowed.push(...extras.slice(0, limit - allowed.length));
  const readTwice = new Set<string>();
  let succeeded = 0;
  // Collected in plan order, so that the same replies always give the same finding IDs.
  const results: Omit<Candidate, "id">[][] = allowed.map(() => []);
  const passesOver = new Map(
    [...Map.groupBy(allowed, (c) => c.pkg)].map(([pkg, own]) => [
      pkg,
      own.filter((c) => c.role === features.discovery).length,
    ]),
  );
  // Passes over one package share the start of their prompt. The first one has to finish before the others can read
  // it from the cache, and then they go together.
  const chains = Map.groupBy(allowed.entries(), ([, c]) => c.pkg)
    .values()
    .flatMap((own) => Map.groupBy(own, ([, c]) => c.role).values());
  await pool([...chains], config.budget["max-concurrency"], async ([first, ...others]) => {
    const [i, call] = first!;
    const model = call.role === "overview" ? "generator" : call.role;
    const ctx: GenerationContext = {
      gateway: args.gateway,
      renderer: args.renderer,
      config,
      rulesText: input.rulesText,
      pullRequest: input.pullRequest,
      cacheSystem: allowed.filter((c) => (c.role === "overview" ? "generator" : c.role) === model).length >= 3,
      cachePackage: passesOver.get(call.pkg)! > 1 && call.role === features.discovery,
    };
    try {
      results[i] =
        call.role === "overview"
          ? await compareChanges(call.pkg, call.categories, ctx)
          : await generateFindings(call.pkg, call.categories, call.role, ctx);
      succeeded++;
      if (call.role === "direct-reviewer") for (const u of call.pkg.units) readTwice.add(u.id);
      // A missing second look makes the review partial, but the code was still reviewed.
      if (call.role === features.discovery) {
        for (const u of call.pkg.units) {
          const left = pending.get(u.id)! - 1;
          pending.set(u.id, left);
          if (left === 0) reviewed.add(u.id);
        }
      }
    } catch (error) {
      const why = interruption(error, input.signal);
      const what = {
        generator: "part of the change",
        "direct-reviewer": "a direct review of high-risk code",
        overview: "the comparison between files",
      }[call.role];
      if (!call.extra) {
        partial.add(`${what} was not completed: ${why}`);
        for (const u of call.pkg.units) unfinished.add(u.id);
      }
    }
    return others.map((o) => [o]);
  });
  for (const found of results) args.collect(found);
  return { planned: calls.length, succeeded, reviewed, unfinished, readTwice };
}
