import * as z from "zod/v4";

const effort = z.enum(["low", "medium", "high", "xhigh", "max"]);

const role = (model: string, defaultEffort: z.infer<typeof effort>, maxOutput: number) =>
  z
    .strictObject({
      model: z.string().default(model),
      effort: effort.default(defaultEffort),
      // Thinking tokens count towards this limit, so it is larger than the JSON alone needs.
      "max-output-tokens": z.int().min(512).max(32_000).default(maxOutput),
    })
    .prefault({});

const HAIKU = "claude-haiku-5-5";
const SONNET = "claude-sonnet-5-6";

export const PROFILES = ["economy", "balanced", "deep"] as const;
export type Profile = (typeof PROFILES)[number];

/** Every key has a default, so an empty document is a valid configuration. */
export const ConfigSchema = z.strictObject({
  version: z.literal(1).default(1),
  review: z
    .strictObject({
      profile: z.enum(PROFILES).default("balanced"),
      mode: z.enum(["incremental", "full"]).default("incremental"),
      "review-drafts": z.boolean().default(false),
      "max-inline-comments": z.int().min(0).max(50).default(10),
      "max-comments-per-file": z.int().min(1).max(50).default(3),
      "critical-ignores-limits": z.boolean().default(true),
    })
    .prefault({}),
  models: z
    .strictObject({
      provider: z.literal("anthropic").default("anthropic"),
      generator: role(HAIKU, "low", 6000),
      "direct-reviewer": role(SONNET, "medium", 4000),
      adversary: role(HAIKU, "low", 3000),
      judge: role(SONNET, "medium", 4000),
      escalation: role(SONNET, "high", 6000),
      reranker: role(HAIKU, "low", 2000),
      /** USD per million tokens, for models that are not in the built-in price table. */
      pricing: z
        .record(
          z.string(),
          z.strictObject({
            input: z.number().positive(),
            output: z.number().positive(),
            "cache-write": z.number().positive().optional(),
            "cache-read": z.number().positive().optional(),
          }),
        )
        .default({}),
    })
    .prefault({}),
  budget: z
    .strictObject({
      "max-cost-usd": z.number().positive().max(25).default(0.15),
      "max-model-calls": z.int().min(1).max(500).default(30),
      "max-concurrency": z.int().min(1).max(16).default(4),
      "max-escalations": z.int().min(0).max(20).default(2),
      "timeout-seconds": z.int().min(10).max(3600).default(420),
      /** Discovery may not spend more than this share, so judging is always affordable. */
      "discovery-share": z.number().min(0.1).max(0.9).default(0.55),
    })
    .prefault({}),
  context: z
    .strictObject({
      "max-tokens-per-unit": z.int().min(500).max(100_000).default(12_000),
      "max-dependency-depth": z.int().min(0).max(3).default(2),
      "include-callers": z.boolean().default(true),
      "include-tests": z.boolean().default(true),
      "include-base-revision": z.boolean().default(true),
    })
    .prefault({}),
  verification: z
    .strictObject({
      "require-independent-judge": z.boolean().default(true),
      "require-regression-relevance": z.boolean().default(true),
      "reject-unresolved-assumptions": z.boolean().default(true),
      "max-context-expansions": z.int().min(0).max(1).default(1),
      counterexamples: z.enum(["off", "high-severity", "all"]).default("high-severity"),
      "second-judge": z.enum(["off", "critical", "high-and-critical"]).default("critical"),
      "semantic-rerank": z.boolean().default(false),
    })
    .prefault({}),
  ranking: z
    .strictObject({
      "min-quality-score": z.number().min(0).max(100).default(85),
      "min-evidence-score": z.number().min(0).max(100).default(90),
      "min-correctness-score": z.number().min(0).max(100).default(90),
      "min-regression-score": z.number().min(0).max(100).default(90),
    })
    .prefault({}),
  categories: z
    .strictObject({
      correctness: z.boolean().default(true),
      security: z.boolean().default(true),
      concurrency: z.boolean().default(true),
      reliability: z.boolean().default(true),
      "data-integrity": z.boolean().default(true),
      "api-compatibility": z.boolean().default(true),
      performance: z.boolean().default(true),
      "test-regressions": z.boolean().default(true),
      style: z.boolean().default(false),
      documentation: z.boolean().default(false),
    })
    .prefault({}),
  rules: z
    .array(z.string())
    .max(20)
    .default(["AGENTS.md", "CLAUDE.md", "CONTRIBUTING.md", ".github/review-rules.md"]),
  paths: z
    .strictObject({
      exclude: z
        .array(z.string())
        .default([
          "**/*.lock",
          "**/package-lock.json",
          "**/pnpm-lock.yaml",
          "**/go.sum",
          "**/vendor/**",
          "**/node_modules/**",
          "**/dist/**",
          "**/generated/**",
          "**/*.min.js",
          "**/*.snap",
        ]),
    })
    .prefault({}),
  security: z
    .strictObject({
      "external-forks": z.enum(["disabled", "approval-required", "allowed"]).default("approval-required"),
      "approval-label": z.string().min(1).default("ai-review-approved"),
      "redact-secrets": z.boolean().default(true),
    })
    .prefault({}),
  publication: z
    .strictObject({
      "update-summary": z.boolean().default(true),
    })
    .prefault({}),
  observability: z
    .strictObject({
      "log-level": z.enum(["debug", "info", "warn", "error"]).default("info"),
    })
    .prefault({}),
});

export type Config = z.infer<typeof ConfigSchema>;
