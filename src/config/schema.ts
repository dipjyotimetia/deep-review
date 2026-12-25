import * as z from "zod/v4";
import { IMAGE, isRepositoryPath } from "../reproduce/contracts.ts";
import { DEFAULT_MODELS, PROVIDERS, type ProviderId } from "../models/catalog.ts";

const effort = z.enum(["low", "medium", "high", "xhigh", "max"]);

const role = (tier: Tier, defaultEffort: z.infer<typeof effort>, maxOutput: number) =>
  z
    .strictObject({
      /** The default is models.provider. */
      provider: z.enum(PROVIDERS).optional(),
      /** The default depends on the provider. */
      model: z.string().min(1).optional(),
      effort: effort.default(defaultEffort),
      // Thinking tokens count towards this limit, so it is larger than the JSON alone needs.
      "max-output-tokens": z.int().min(512).max(32_000).default(maxOutput),
    })
    .prefault({})
    .transform((r) => ({ ...r, tier }));

type Tier = "small" | "strong";

export const ROLES = ["generator", "direct-reviewer", "adversary", "judge", "escalation", "reranker"] as const;

/** Only encrypted, or on this machine. Source code is sent to this address. */
const isSafeUrl = (value: string): boolean => {
  const url = URL.parse(value);
  return (
    url !== null &&
    !url.username &&
    (url.protocol === "https:" ||
      (url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)))
  );
};

export const PROFILES = ["economy", "balanced", "deep"] as const;
export type Profile = (typeof PROFILES)[number];

export const MAX_MODEL_CALLS = 500;

/** Every key has a default, so an empty document is a valid configuration. */
export const ConfigSchema = z.strictObject({
  version: z.literal(1).default(1),
  review: z
    .strictObject({
      profile: z.enum(PROFILES).default("balanced"),
      mode: z.enum(["incremental", "full"]).default("incremental"),
      "review-drafts": z.boolean().default(false),
      /** After a push, wait this long for the next one. The workflow cancels a review that a newer push replaces. */
      "settle-seconds": z.int().min(0).max(600).default(10),
      "max-inline-comments": z.int().min(0).max(50).default(10),
      "max-comments-per-file": z.int().min(1).max(50).default(3),
      "critical-ignores-limits": z.boolean().default(true),
      /** Check earlier findings again after a push, and close the ones that were fixed. */
      "resolve-fixed": z.boolean().default(true),
      /** What the strong model reads itself, next to the small one. "all" leaves out tests and documentation. */
      "strong-reader": z.enum(["high-risk", "all"]).default("all"),
      /** Act on what people with access to the repository reply to a finding. */
      "read-replies": z.boolean().default(true),
    })
    .prefault({}),
  models: z
    .strictObject({
      provider: z.enum(PROVIDERS).default("anthropic"),
      /** Judge with another vendor when the action has its key. A provider or model written for a role wins. */
      "cross-vendor-judge": z.boolean().default(true),
      /** Address of the openai-compatible provider. */
      "base-url": z
        .string()
        .refine(isSafeUrl, "must be an https URL without credentials, or http on localhost")
        .optional(),
      generator: role("small", "low", 6000),
      "direct-reviewer": role("strong", "medium", 4000),
      adversary: role("small", "low", 3000),
      judge: role("strong", "medium", 4000),
      escalation: role("strong", "high", 6000),
      reranker: role("small", "low", 2000),
      /** USD per million tokens, for models that are not in the built-in price table. */
      pricing: z
        .record(
          z.string(),
          z.strictObject({
            input: z.number().nonnegative(),
            output: z.number().nonnegative(),
            "cache-write": z.number().nonnegative().optional(),
            "cache-read": z.number().nonnegative().optional(),
          }),
        )
        .default({}),
    })
    .prefault({})
    .transform((models, ctx) => {
      const settle = (
        name: string,
        {
          tier,
          ...r
        }: {
          tier: Tier;
          provider?: ProviderId | undefined;
          model?: string | undefined;
          effort: z.infer<typeof effort>;
          "max-output-tokens": number;
        },
      ) => {
        const provider = r.provider ?? models.provider;
        const model = r.model ?? DEFAULT_MODELS[provider]?.[tier];
        if (!model)
          ctx.addIssue({
            code: "custom",
            path: [name, "model"],
            message: `the provider "${provider}" has no default model, so name one`,
          });
        if (provider === "openai-compatible" && !models["base-url"])
          ctx.addIssue({
            code: "custom",
            path: ["base-url"],
            message: 'the provider "openai-compatible" needs a base-url',
          });
        return { ...r, provider, model: model ?? "" };
      };
      return {
        ...models,
        generator: settle("generator", models.generator),
        "direct-reviewer": settle("direct-reviewer", models["direct-reviewer"]),
        adversary: settle("adversary", models.adversary),
        judge: settle("judge", models.judge),
        escalation: settle("escalation", models.escalation),
        reranker: settle("reranker", models.reranker),
      };
    }),
  budget: z
    .strictObject({
      "max-cost-usd": z.number().positive().max(25).default(2),
      "max-model-calls": z
        .int()
        .min(1)
        .max(MAX_MODEL_CALLS)
        .default(300)
        .describe("Unless it is written, it grows with max-cost-usd"),
      "max-concurrency": z.int().min(1).max(16).default(8),
      "max-escalations": z.int().min(0).max(20).default(5),
      "timeout-seconds": z.int().min(10).max(3600).default(600),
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
      /** How many times the judge may ask for more code. */
      "max-context-expansions": z.int().min(0).max(3).default(2),
      counterexamples: z.enum(["off", "high-severity", "all"]).default("high-severity"),
      "second-judge": z.enum(["off", "critical", "high-and-critical"]).default("critical"),
      "semantic-rerank": z.boolean().default(false),
      /** Ask the second judge too before a serious finding is dropped because the first one turned it down. */
      "second-look": z.boolean().default(true),
      /** Rules that type check changed TypeScript. Nothing is installed or executed. */
      "type-analysis": z.boolean().default(true),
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
  rules: z.array(z.string()).max(20).default(["AGENTS.md", "CLAUDE.md", "CONTRIBUTING.md", ".github/review-rules.md"]),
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
          "**/*.min.css",
          "**/*.map",
          "**/npm-shrinkwrap.json",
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
      /** Comments on serious findings that the judges could not settle. With 0, the summary only lists them. */
      "max-unconfirmed": z.int().min(0).max(20).default(3),
      /** Explain the change in the pull request's Artifacts tab. "auto" leaves out changes that explain themselves. */
      walkthrough: z.enum(["off", "auto", "always"]).default("auto"),
    })
    .prefault({}),
  /** When the action fails, so that a required check can block the merge. */
  gate: z
    .strictObject({
      /** Open findings of this severity or worse, also those of earlier reviews and unconfirmed ones. */
      "fail-on": z.enum(["off", "critical", "high"]).default("critical"),
      /** Anything but a complete review of the current commit: no key, no label on a fork, or a part that was not read. */
      "require-complete": z.boolean().default(true),
    })
    .prefault({}),
  /** Tests for serious findings. They run in a separate job, see docs/reproduction.md. */
  reproduction: z
    .strictObject({
      enabled: z.boolean().default(false),
      /** Holds everything the tests need, because nothing can be downloaded. Pinned by digest. */
      image: z.string().regex(IMAGE, "must be pinned, as in name@sha256:...").optional(),
      /** One list item per argument. {test} is the path of the test file. */
      command: z.array(z.string().min(1)).default([]),
      /** Where the test file goes. {id} is different for every finding. */
      "test-path": z
        .string()
        .refine(isRepositoryPath, "must be a relative path inside the repository")
        .default("deep-review-{id}.test"),
      "timeout-seconds": z.int().min(1).max(900).default(120),
      "memory-mb": z.int().min(64).max(16_384).default(2048),
      "max-findings": z.int().min(1).max(5).default(2),
    })
    .prefault({})
    .superRefine((r, ctx) => {
      if (!r.enabled) return;
      if (!r.image) ctx.addIssue({ code: "custom", path: ["image"], message: "is needed to run tests" });
      if (!r.command.some((c) => c.includes("{test}")))
        ctx.addIssue({ code: "custom", path: ["command"], message: "must contain {test}" });
      if (!r["test-path"].includes("{id}"))
        ctx.addIssue({ code: "custom", path: ["test-path"], message: "must contain {id}" });
    }),
  observability: z
    .strictObject({
      "log-level": z.enum(["debug", "info", "warn", "error"]).default("info"),
    })
    .prefault({}),
});

export type Config = z.infer<typeof ConfigSchema>;
