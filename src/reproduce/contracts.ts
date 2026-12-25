import { posix } from "node:path";
import * as z from "zod/v4";
import { sha256 } from "../security/hash.ts";

const sha = z.string().regex(/^[0-9a-f]{40}([0-9a-f]{24})?$/);
const fingerprint = z.string().regex(/^[0-9a-f]{32}$/);
export const MAX_TEST_CHARS = 20_000;

/** Fixed content only: with a tag, somebody else could decide later what runs. */
export const IMAGE = /^[a-z0-9][\w.\-/:]*@sha256:[0-9a-f]{64}$/;

export const isRepositoryPath = (path: string): boolean =>
  path !== "" &&
  !path.startsWith("/") &&
  !/[\\\0:]/.test(path) &&
  posix.normalize(path) === path &&
  !path.split("/").some((p) => p === ".." || p.toLowerCase() === ".git");

/** Written by the review job. Everything that decides what runs comes from the base branch's configuration. */
export const PlanSchema = z.strictObject({
  version: z.literal(1),
  repository: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
  pullRequest: z.int().positive(),
  baseSha: sha,
  headSha: sha,
  image: z.string().regex(IMAGE),
  command: z.array(z.string()).min(1),
  timeoutSeconds: z.int().min(1).max(900),
  memoryMb: z.int().min(64).max(16_384),
  tests: z
    .array(
      z.strictObject({
        fingerprint,
        path: z.string().refine(isRepositoryPath),
        content: z.string().min(1).max(MAX_TEST_CHARS),
      }),
    )
    .max(5),
});
export type Plan = z.infer<typeof PlanSchema>;

const run = z.enum(["passed", "failed", "error"]);
/** Comes from a job that ran code from the pull request, so nothing in it is taken at its word. */
export const ResultsSchema = z.strictObject({
  version: z.literal(1),
  plan: z.string().regex(/^[0-9a-f]{64}$/),
  results: z.array(z.strictObject({ fingerprint, base: z.array(run).max(2), head: z.array(run).max(2) })).max(5),
});
export type Results = z.infer<typeof ResultsSchema>;
export type RunOutcome = z.infer<typeof run>;

export const planDigest = (plan: Plan): string => sha256(JSON.stringify(PlanSchema.parse(plan)));

/** Twice each, so that a flaky test does not count. */
export const isReproduced = (r: Results["results"][number]): boolean =>
  r.base.length === 2 &&
  r.head.length === 2 &&
  r.base.every((x) => x === "passed") &&
  r.head.every((x) => x === "failed");
