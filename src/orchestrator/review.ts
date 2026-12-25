import { configDigest, ConfigError, parseConfig, type ConfigOverrides } from "../config/load.ts";
import type { Config } from "../config/schema.ts";
import type { ApprovedFinding, ReviewSnapshot } from "../contracts.ts";
import { estimateTokens } from "../evidence/store.ts";
import { GitRepo } from "../git/repo.ts";
import { lessons, type Lesson } from "../github/lessons.ts";
import {
  feedbackOn,
  knownFindings,
  mistakes,
  previousSummary,
  type KnownFinding,
  type SummaryState,
} from "../github/metadata.ts";
import { GitHubError, type GitHubPort, type PullRequest } from "../github/port.ts";
import {
  annotateSummary,
  isCurrent,
  openFindings,
  publishFindings,
  publishFollowUps,
  publishSummary,
  publishWalkthrough,
  settledByPeople,
  type FollowUps,
  type PublicationResult,
} from "../github/publisher.ts";
import { notReviewed, renderSummary, underReview } from "../github/render.ts";
import { responses, type Argument, type Response } from "../github/replies.ts";
import type { ModelProvider } from "../models/provider.ts";
import { gateOf, NOTHING_TO_GATE, type Gate } from "../policy/gate.ts";
import { relocate } from "../ranking/relocate.ts";
import { sha256 } from "../security/hash.ts";
import { revealInvisible } from "../security/text.ts";
import { PlanSchema, type Plan } from "../reproduce/contracts.ts";
import type { LinterResult } from "../report/sarif-import.ts";
import { toSarif } from "../report/sarif.ts";
import { MissingCredentials, providersOf } from "../models/router.ts";
import { buildReport, evidenceView, type ReviewReport } from "../telemetry/report.ts";
import type { Telemetry } from "../telemetry/telemetry.ts";
import { ENGINE_VERSION, POLICY_VERSION } from "../version.ts";
import { renderWalkthrough } from "../walkthrough/render.ts";
import { runPipeline, verifiedOf } from "./pipeline.ts";
import { readKeys, toState, type Resume } from "./progress.ts";

const MAX_RULES_TOKENS = 4000;
const NO_RESULT = "the review stopped before it had a result, see the log of the workflow run";

export interface ReviewOptions {
  github: GitHubPort;
  repository: string;
  gitRemote: string;
  /** Page of the repository, for links. */
  webUrl: string;
  gitToken: string | null;
  configPath: string;
  overrides: ConfigOverrides;
  /** Account whose comments count as ours. */
  bot: string;
  dryRun: boolean;
  force: boolean;
  /** The review was started by a push to an open pull request, and the next push may be close behind. */
  pushed?: boolean;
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
  /** Explains the change, as Markdown. Null when there is none. */
  walkthrough: string | null;
}

/** For a review that ended without publishing anything. */
const unpublished = (report: ReviewReport): ReviewOutcome => ({
  report,
  summary: renderSummary(report, null),
  sarif: null,
  plan: null,
  walkthrough: null,
});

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
  sha256(
    [s.repositoryId, s.pullRequest, s.baseSha, s.headSha, s.configDigest, ENGINE_VERSION, s.policyVersion].join("\0"),
  );

export async function reviewPullRequest(options: ReviewOptions): Promise<ReviewOutcome> {
  const { github, telemetry, bot } = options;
  const skip = (reason: string, gate: Gate): ReviewOutcome => {
    telemetry.log("info", "review skipped", { reason });
    return unpublished(buildReport("skipped", [reason], telemetry, null, null, null, 0, gate));
  };

  const pr = await telemetry.span("github.fetch_snapshot", () => github.pullRequest());
  if (pr.state !== "open") return skip("the pull request is closed", NOTHING_TO_GATE);
  const mergeBaseSha = await github.mergeBase(pr.baseSha, pr.headSha);

  const deadline = new AbortController();
  const signal = AbortSignal.any([options.signal, deadline.signal]);
  let timer: ReturnType<typeof setTimeout> | undefined;
  // Configuration first, from the base commit alone. A fork that is not approved is never downloaded.
  const repo = await GitRepo.fetchCommits(options.gitRemote, [pr.baseSha], options.gitToken, options.signal);
  /** What to do with the summary when the review ends without one of its own. */
  let abandon: (() => Promise<void>) | null = null;
  try {
    const config = parseConfig(await repo.read(pr.baseSha, options.configPath), options.overrides);
    telemetry.configure(config.observability["log-level"]);
    const refusal = whyNotReviewed(pr, config);
    const missing = gateOf(config.gate, "skipped", []);
    if (refusal) return skip(refusal.reason, refusal.deliberate ? NOTHING_TO_GATE : missing);
    let provider: ModelProvider;
    try {
      provider = options.createProvider(config);
    } catch (error) {
      if (error instanceof MissingCredentials) return skip(error.message, missing);
      throw error;
    }

    const settle = options.pushed ? config.review["settle-seconds"] * 1000 : 0;
    if (settle > 0) {
      telemetry.log("info", "waiting for further pushes", { seconds: settle / 1000 });
      await pause(settle, options.signal);
      if (options.signal.aborted) return skip("the review was cancelled", missing);
      if ((await github.pullRequest()).headSha !== pr.headSha)
        return skip("a newer push replaced this commit", NOTHING_TO_GATE);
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
    const comments = await github.reviewComments();
    const reported = knownFindings(comments, bot);
    // Resolved by a person. That is their decision, so it is neither checked nor posted again.
    const settled = await settledByPeople(github, reported, pr);
    const known = reported.map((k) => ({ ...k, resolved: settled.has(k.commentId) }));
    const replies = config.review["read-replies"] ? responses(comments, known) : new Map<number, Response>();
    const decided: FollowUps["decided"] = [];
    const weigh = new Map<number, Argument>();
    const open = known.filter((k) => {
      if (k.resolved || k.closed) return false;
      const { decision, argument } = replies.get(k.commentId) ?? {};
      if (argument) weigh.set(k.commentId, argument);
      if (decision) decided.push({ finding: k, ...decision });
      return !decision;
    });
    // Running a finished review again is how people get an answer to a reply without a push.
    const unanswered = decided.length > 0 || weigh.size > 0;
    const stood = [...(previous?.state.open ?? [])].sort().join();
    const changed = stood !== idsOf(open).sort().join();
    if (!options.force && previous?.state.run === key && previous.state.complete && !unanswered && !changed) {
      const listed = (previous.state.listed ?? []).map((severity) => ({ severity }));
      return skip("this commit was already reviewed", gateOf(config.gate, "complete", [...open, ...listed]));
    }

    for (const sha of [mergeBaseSha, pr.headSha]) {
      if (!(await repo.tryFetch(sha))) throw new Error(`Could not fetch commit ${sha.slice(0, 12)}`);
    }
    const resume = options.force ? null : await resumeFrom(previous?.state ?? null, snapshot, config, repo, telemetry);
    timer = setTimeout(
      () => deadline.abort(new Error("Review time limit reached")),
      config.budget["timeout-seconds"] * 1000 + settle - (Date.now() - telemetry.startedAt),
    );

    const feedback = feedbackOn(comments, bot, settled, replies);
    const writes = !options.dryRun && config.publication["update-summary"];
    const state = {
      run: key,
      head: snapshot.headSha,
      mergeBase: snapshot.mergeBaseSha,
      config: snapshot.configDigest,
      engine: ENGINE_VERSION,
      policy: POLICY_VERSION,
    };
    if (writes) {
      const { body = "", state: old } = previous ?? {};
      if (previous) await annotateSummary(github, previous, underReview(body, pr.headSha, old!.head));
      abandon = async () => {
        if (previous) return annotateSummary(github, previous, notReviewed(body, pr.headSha, old!.head));
        const failed = buildReport("failed", [NO_RESULT], telemetry, snapshot);
        await publishSummary(
          github,
          renderSummary(failed, { ...state, complete: false, done: "" }),
          bot,
          options.retryBackoffMs,
        );
      };
    }

    telemetry.log("info", "review started", {
      pullRequest: pr.number,
      head: pr.headSha,
      mergeBase: mergeBaseSha,
      incremental: resume !== null,
    });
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
        resume,
        known: await relocate(known, repo, snapshot.headSha),
        open,
        arguments: weigh,
        linters: options.linters ?? [],
        ...(options.retryBackoffMs === undefined ? {} : { retryBackoffMs: options.retryBackoffMs }),
      }),
    );

    if (options.signal.aborted) {
      // A newer run has taken over. Publishing now would only race with it.
      abandon = null;
      return unpublished(
        buildReport("stale", ["the review was cancelled"], telemetry, snapshot, result, null, 0, missing),
      );
    }

    const publication: PublicationResult | "stale" = await telemetry.span("github.publish", async () => {
      const wanted = [...result.publish, ...result.questions];
      if (options.dryRun) return { posted: wanted, alreadyThere: [], unattached: [] };
      if (!(await isCurrent(github, snapshot, pr.baseRef))) return "stale";
      const outcome = await publishFindings(
        github,
        snapshot,
        wanted,
        evidenceView(result.records),
        bot,
        options.retryBackoffMs,
      );
      const { marked, resolved } = await publishFollowUps(
        github,
        { fixed: result.fixed, decided, answers: result.answers },
        snapshot.headSha,
      );
      if (marked > 0) telemetry.log("info", "earlier findings closed", { marked, resolved });
      return outcome;
    });
    if (publication === "stale") {
      // After a push, the review of the new commit writes the summary. A new target branch starts none by itself.
      if ((await github.pullRequest()).headSha === snapshot.headSha) await abandon?.();
      const reason = "the pull request changed while it was being reviewed";
      return unpublished(buildReport("stale", [reason], telemetry, snapshot, result, null, 0, missing));
    }

    const stands = options.dryRun
      ? [...open.filter((k) => !result.fixed.some((f) => f.finding === k)), ...publication.posted.map(asKnown)]
      : await openFindings(github, bot, pr);
    // GitHub can take a moment to list what it has just stored.
    const listing = new Set(stands.map((k) => k.fingerprint));
    stands.push(...(options.dryRun ? [] : publication.posted.filter((f) => !listing.has(f.fingerprint)).map(asKnown)));
    const listed = [...publication.unattached, ...result.overflow];
    const severities = listed.map((f) => ({ severity: f.finalSeverity, unconfirmed: f.doubt !== undefined }));
    const gate = gateOf(config.gate, result.status, [...stands, ...severities]);
    const reportNow = () =>
      buildReport(
        result.status,
        result.statusReasons,
        telemetry,
        snapshot,
        result,
        feedback,
        decided.length + result.answers.filter((a) => a.withdrawn).length,
        gate,
      );
    const learned =
      options.dryRun || !config.review["read-replies"]
        ? []
        : await learn(
            github,
            pr.number,
            bot,
            new Set(
              decided
                .map((d) => d.finding.commentId)
                .concat(result.answers.filter((a) => a.withdrawn).map((a) => a.finding.commentId)),
            ),
          );
    const pullRequestUrl = `${options.webUrl}/pull/${pr.number}`;
    const summarise = (report: ReviewReport, artifact: number | null): string =>
      renderSummary(
        report,
        {
          ...state,
          complete: result.status === "complete",
          open: idsOf(stands),
          ...(listed.length > 0 ? { listed: listed.map((f) => f.finalSeverity) } : {}),
          ...toState(result.progress, listed),
        },
        {
          unattached: publication.unattached,
          overflow: result.overflow,
          open: stands,
          learned,
          walkthroughUrl: artifact === null ? null : `${pullRequestUrl}/artifacts/${artifact}`,
          pullRequestUrl,
        },
      );
    // The findings and the verdict are what people wait for. The explanation is added when it is ready.
    if (writes) await publishSummary(github, summarise(reportNow(), null), bot, options.retryBackoffMs);
    abandon = null;
    const explanation = await result.explain();
    const walkthrough = explanation && renderWalkthrough(explanation, snapshot, options.webUrl);
    const artifact =
      walkthrough !== null && !options.dryRun
        ? await telemetry.span("github.publish_walkthrough", () =>
            publishWalkthrough(github, walkthrough, snapshot.headSha, telemetry),
          )
        : null;
    const report = reportNow();
    const summary = summarise(report, artifact);
    if (writes && artifact !== null) await publishSummary(github, summary, bot, options.retryBackoffMs);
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
    return {
      report,
      summary,
      sarif: toSarif(verifiedOf(result), snapshot.headSha),
      plan,
      walkthrough,
    };
  } catch (error) {
    if (error instanceof ConfigError) {
      return unpublished(buildReport("failed", [error.message], telemetry));
    }
    // After a cancellation the newer run writes the summary.
    if (!options.signal.aborted) await abandon?.().catch(() => undefined);
    throw error;
  } finally {
    clearTimeout(timer);
    await repo.dispose();
  }
}

interface Refusal {
  reason: string;
  /** The settings say that such a pull request needs no review, or it cannot be merged yet. */
  deliberate: boolean;
}

function whyNotReviewed(pr: PullRequest, config: Config): Refusal | null {
  // OpenAI's documentation rules this out: https://learn.chatgpt.com/docs/auth/ci-cd-auth
  if (pr.isPublic && providersOf(config).includes("codex"))
    return {
      reason: "a ChatGPT plan may not be used for public repositories, so use the openai provider with an API key here",
      deliberate: false,
    };
  if (pr.draft && !config.review["review-drafts"]) return { reason: "the pull request is a draft", deliberate: true };
  if (pr.headRepoId !== pr.baseRepoId) {
    const policy = config.security["external-forks"];
    if (policy === "disabled") return { reason: "reviews of forks are turned off", deliberate: true };
    const label = config.security["approval-label"];
    if (policy === "approval-required" && !pr.labels.includes(label))
      return {
        reason: `a maintainer has to add the label "${label}" before a fork is reviewed`,
        deliberate: false,
      };
  }
  return null;
}

const idsOf = (known: KnownFinding[]): number[] => known.map((k) => k.commentId).filter((id) => id > 0);

/** For a comment that does not exist, as in a dry run, or that GitHub does not list yet. */
const asKnown = (f: ApprovedFinding): KnownFinding => ({
  path: f.anchor.path,
  line: f.anchor.line,
  side: f.anchor.side,
  symbol: f.symbol,
  category: f.category,
  text: f.title,
  fingerprint: f.fingerprint,
  commentId: 0,
  severity: f.finalSeverity,
  unconfirmed: f.doubt !== undefined,
});

/**
 * Where to go on. With other settings, or after a rebase, nobody vouches for what was reviewed before. What the
 * judge turned down is still worth knowing then, because it is only used for code that has not changed.
 */
async function resumeFrom(
  previous: SummaryState | null,
  now: ReviewSnapshot,
  config: Config,
  repo: GitRepo,
  telemetry: Telemetry,
): Promise<Resume | null> {
  if (!previous) return null;
  const startOver = (reason: string): null => {
    telemetry.log("info", "the review starts over", { reason });
    return null;
  };
  if (previous.config !== now.configDigest) return startOver("the settings or conventions changed");
  if (previous.engine !== ENGINE_VERSION || previous.policy !== now.policyVersion)
    return startOver("the last review was made by another version");
  if (!(await repo.tryFetch(previous.head))) return startOver("the commit of the last review could not be fetched");
  const { head, rejected = [] } = previous;
  if (config.review.mode !== "incremental" || previous.mergeBase !== now.mergeBaseSha)
    return { head, done: new Set(), rejected };
  // Without a list, everything was finished.
  return { head, done: previous.done === undefined ? "all" : readKeys(previous.done), rejected };
}

/** Only asks for other pull requests when somebody has just turned down a finding in this one. */
async function learn(github: GitHubPort, number: number, bot: string, now: ReadonlySet<number>): Promise<Lesson[]> {
  if (now.size === 0) return [];
  try {
    const here = mistakes(await github.reviewComments(), bot, number).filter((m) => now.has(m.commentId));
    if (here.length === 0) return [];
    return lessons(
      here,
      mistakes(await github.recentReviewComments(), bot).filter((m) => !now.has(m.commentId)),
    );
  } catch (error) {
    // Only a hint. A review does not fail over it.
    if (error instanceof GitHubError) return [];
    throw error;
  }
}

function pause(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
    if (signal.aborted) done();
  });
}
