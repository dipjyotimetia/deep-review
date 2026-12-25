import { configDigest, ConfigError, parseConfig, type ConfigOverrides } from "../config/load.ts";
import type { Config } from "../config/schema.ts";
import type { ReviewSnapshot } from "../contracts.ts";
import { estimateTokens } from "../evidence/store.ts";
import { GitRepo } from "../git/repo.ts";
import { feedbackOn, knownFindings, previousSummary, type SummaryState } from "../github/metadata.ts";
import type { GitHubPort, PullRequest } from "../github/port.ts";
import { isCurrent, publishFindings, publishFollowUps, publishSummary, type FollowUps, type PublicationResult } from "../github/publisher.ts";
import { renderSummary } from "../github/render.ts";
import { responses, type Argument, type Response } from "../github/replies.ts";
import type { ModelProvider } from "../models/provider.ts";
import { sha256 } from "../security/hash.ts";
import { revealInvisible } from "../security/text.ts";
import { PlanSchema, type Plan } from "../reproduce/contracts.ts";
import type { LinterResult } from "../report/sarif-import.ts";
import { toSarif } from "../report/sarif.ts";
import { MissingCredentials, providersOf } from "../models/router.ts";
import { buildReport, evidenceView, type ReviewReport } from "../telemetry/report.ts";
import type { Telemetry } from "../telemetry/telemetry.ts";
import { ENGINE_VERSION, POLICY_VERSION } from "../version.ts";
import { runPipeline } from "./pipeline.ts";

const MAX_RULES_TOKENS = 4000;

export interface ReviewOptions {
  github: GitHubPort;
  repository: string;
  gitRemote: string;
  gitToken: string | null;
  configPath: string;
  overrides: ConfigOverrides;
  /** Account whose comments count as ours. */
  bot: string;
  dryRun: boolean;
  force: boolean;
  telemetry: Telemetry;
  signal: AbortSignal;
  createProvider: (config: Config) => ModelProvider;
  linters?: LinterResult[];
  retryBackoffMs?: number;
}

export interface ReviewOutcome {
  report: ReviewReport;
  summary: string;
  sarif: object | null;
  /** For the job that tries to reproduce findings. Null when there is nothing to run. */
  plan: Plan | null;
}

/** Project conventions come from the trusted base commit. A pull request cannot change how it is reviewed. */
export async function loadRules(repo: GitRepo, sha: string, paths: string[]): Promise<string> {
  const parts: string[] = [];
  let budget = MAX_RULES_TOKENS;
  for (const path of paths) {
    const text = await repo.read(sha, path);
    if (!text?.trim()) continue;
    const clipped = revealInvisible(text).slice(0, Math.floor(budget * 2.8));
    budget -= estimateTokens(clipped);
    parts.push(`From ${path}:\n${clipped.trim()}`);
    if (budget <= 100) break;
  }
  return parts.join("\n\n");
}

const runKey = (s: ReviewSnapshot): string =>
  sha256([s.repositoryId, s.pullRequest, s.baseSha, s.headSha, s.configDigest, ENGINE_VERSION, s.policyVersion].join("\0"));

export async function reviewPullRequest(options: ReviewOptions): Promise<ReviewOutcome> {
  const { github, telemetry, bot } = options;
  const skip = (reason: string): ReviewOutcome => {
    telemetry.log("info", "review skipped", { reason });
    const report = buildReport("skipped", [reason], telemetry);
    return { report, summary: renderSummary(report, null), sarif: null, plan: null };
  };

  const pr = await telemetry.span("github.fetch_snapshot", () => github.pullRequest());
  if (pr.state !== "open") return skip("the pull request is closed");
  const mergeBaseSha = await github.mergeBase(pr.baseSha, pr.headSha);

  const deadline = new AbortController();
  const signal = AbortSignal.any([options.signal, deadline.signal]);
  let timer: ReturnType<typeof setTimeout> | undefined;
  // Configuration first, from the base commit alone. A fork that is not approved is never downloaded.
  const repo = await GitRepo.fetchCommits(options.gitRemote, [pr.baseSha], options.gitToken, options.signal);
  try {
    const config = parseConfig(await repo.read(pr.baseSha, options.configPath), options.overrides);
    telemetry.configure(config.observability["log-level"]);
    const refusal = whyNotReviewed(pr, config);
    if (refusal) return skip(refusal);
    let provider: ModelProvider;
    try {
      provider = options.createProvider(config);
    } catch (error) {
      if (error instanceof MissingCredentials) return skip(error.message);
      throw error;
    }

    const rulesText = await loadRules(repo, pr.baseSha, config.rules);
    const snapshot: ReviewSnapshot = Object.freeze({
      repositoryId: pr.baseRepoId,
      repository: options.repository,
      pullRequest: pr.number,
      baseSha: pr.baseSha,
      headSha: pr.headSha,
      mergeBaseSha,
      configDigest: configDigest(config, rulesText),
      policyVersion: POLICY_VERSION,
    });
    const key = runKey(snapshot);
    const previous = previousSummary(await github.issueComments(), bot);
    if (!options.force && previous?.state.run === key && previous.state.complete) return skip("this commit was already reviewed");

    for (const sha of [mergeBaseSha, pr.headSha]) {
      if (!(await repo.tryFetch(sha))) throw new Error(`Could not fetch commit ${sha.slice(0, 12)}`);
    }
    const since = options.force ? null : await incrementalStart(previous?.state ?? null, snapshot, config, repo);
    timer = setTimeout(() => deadline.abort(new Error("Review time limit reached")), config.budget["timeout-seconds"] * 1000 - (Date.now() - telemetry.startedAt));

    const comments = await github.reviewComments();
    const known = knownFindings(comments, bot);
    // Resolved by a person. That is their decision, so it is neither checked nor posted again.
    const settled = new Set(known.length === 0 ? [] : (await github.reviewThreads().catch(() => [])).filter((t) => t.resolved).map((t) => t.commentId));
    const replies = config.review["read-replies"] ? responses(comments, known) : new Map<number, Response>();
    const feedback = feedbackOn(comments, bot, settled, replies);
    const decided: FollowUps["decided"] = [];
    const weigh = new Map<number, Argument>();
    const open = known.filter((k) => {
      if (settled.has(k.commentId) || k.closed) return false;
      const { decision, argument } = replies.get(k.commentId) ?? {};
      if (argument) weigh.set(k.commentId, argument);
      if (decision) decided.push({ finding: k, ...decision });
      return !decision;
    });

    telemetry.log("info", "review started", { pullRequest: pr.number, head: pr.headSha, mergeBase: mergeBaseSha, incremental: since !== null });
    const result = await telemetry.span("review.run", async () =>
      runPipeline({
        snapshot,
        repo,
        config,
        rulesText,
        provider,
        telemetry,
        signal,
        pullRequest: { title: pr.title, body: pr.body },
        since,
        known,
        open,
        arguments: weigh,
        linters: options.linters ?? [],
        ...(options.retryBackoffMs === undefined ? {} : { retryBackoffMs: options.retryBackoffMs }),
      }),
    );

    if (options.signal.aborted) {
      // A newer run has taken over. Publishing now would only race with it.
      const report = buildReport("stale", ["the review was cancelled"], telemetry, snapshot, result);
      return { report, summary: renderSummary(report, null), sarif: null, plan: null };
    }

    const publication: PublicationResult | "stale" = await telemetry.span("github.publish", async () => {
      if (options.dryRun) return { posted: result.publish, alreadyThere: [], unattached: [] };
      if (!(await isCurrent(github, snapshot, pr.baseRef))) return "stale";
      const outcome = await publishFindings(github, snapshot, result.publish, evidenceView(result.records), bot, options.retryBackoffMs);
      const { marked, resolved } = await publishFollowUps(github, { fixed: result.fixed, decided, answers: result.answers }, snapshot.headSha);
      if (marked > 0) telemetry.log("info", "earlier findings closed", { marked, resolved });
      return outcome;
    });
    if (publication === "stale") {
      const report = buildReport("stale", ["the pull request changed while it was being reviewed"], telemetry, snapshot, result);
      return { report, summary: renderSummary(report, null), sarif: null, plan: null };
    }

    const report = buildReport(result.status, result.statusReasons, telemetry, snapshot, result, feedback, decided.length + result.answers.filter((a) => a.withdrawn).length);
    const unposted = publication.unattached.length + result.overflow.length;
    const summary = renderSummary(
      report,
      {
        run: key,
        head: snapshot.headSha,
        mergeBase: snapshot.mergeBaseSha,
        config: snapshot.configDigest,
        engine: ENGINE_VERSION,
        policy: POLICY_VERSION,
        // Anything short of complete makes the next run start over.
        complete: result.status === "complete",
        ...(unposted > 0 ? { unposted } : {}),
      },
      publication.unattached,
      result.overflow,
    );
    if (!options.dryRun && config.publication["update-summary"]) await publishSummary(github, summary, bot, options.retryBackoffMs);
    const posted = new Set(publication.posted.map((f) => f.fingerprint));
    const tests = options.dryRun ? [] : result.tests.filter((t) => posted.has(t.fingerprint));
    const { reproduction } = config;
    const plan =
      tests.length === 0
        ? null
        : PlanSchema.parse({
            version: 1,
            repository: options.repository,
            pullRequest: pr.number,
            baseSha: mergeBaseSha,
            headSha: pr.headSha,
            image: reproduction.image,
            command: reproduction.command,
            timeoutSeconds: reproduction["timeout-seconds"],
            memoryMb: reproduction["memory-mb"],
            tests,
          });
    return { report, summary, sarif: toSarif([...result.publish, ...result.overflow], snapshot.headSha), plan };
  } catch (error) {
    if (error instanceof ConfigError) {
      const report = buildReport("failed", [error.message], telemetry);
      return { report, summary: renderSummary(report, null), sarif: null, plan: null };
    }
    throw error;
  } finally {
    clearTimeout(timer);
    await repo.dispose();
  }
}

function whyNotReviewed(pr: PullRequest, config: Config): string | null {
  // OpenAI's documentation rules this out: https://learn.chatgpt.com/docs/auth/ci-cd-auth
  if (pr.isPublic && providersOf(config).includes("codex")) return "a ChatGPT plan may not be used for public repositories, so use the openai provider with an API key here";
  if (pr.draft && !config.review["review-drafts"]) return "the pull request is a draft";
  if (pr.headRepoId !== pr.baseRepoId) {
    const policy = config.security["external-forks"];
    if (policy === "disabled") return "reviews of forks are turned off";
    const label = config.security["approval-label"];
    if (policy === "approval-required" && !pr.labels.includes(label)) return `a maintainer has to add the label "${label}" before a fork is reviewed`;
  }
  return null;
}

/**
 * A partial, reconfigured or rebased review cannot be continued, because nobody vouches for the rest. Neither can
 * one that verified more than it commented on: the next summary replaces the only place that mentions those findings.
 */
async function incrementalStart(previous: SummaryState | null, now: ReviewSnapshot, config: Config, repo: GitRepo): Promise<string | null> {
  if (config.review.mode !== "incremental" || !previous?.complete || previous.unposted) return null;
  if (previous.config !== now.configDigest || previous.engine !== ENGINE_VERSION || previous.policy !== now.policyVersion || previous.mergeBase !== now.mergeBaseSha) return null;
  if (previous.head === now.headSha) return null;
  return (await repo.tryFetch(previous.head)) ? previous.head : null;
}
