import type { ApprovedFinding, ReviewSnapshot } from "../contracts.ts";
import type { EvidenceStoreView } from "../telemetry/report.ts";
import type { Telemetry } from "../telemetry/telemetry.ts";
import type { Answer, FixedFinding } from "../orchestrator/revalidate.ts";
import { safeCode, safeInline } from "../security/text.ts";
import { ARTIFACT_NAME } from "../walkthrough/render.ts";
import { knownFindings, markDone, markHeard, previousSummary, type Closed, type KnownFinding } from "./metadata.ts";
import { GitHubError, type GitHubPort } from "./port.ts";
import { renderFinding } from "./render.ts";
import type { Decision } from "./replies.ts";

export interface FollowUps {
  fixed: FixedFinding[];
  decided: { finding: KnownFinding; kind: Decision; author: string }[];
  answers: Answer[];
}

const CLOSING: Record<Decision, string> = { "wont-fix": "Won't fix", rejected: "Not a defect" };

export interface PublicationResult {
  posted: ApprovedFinding[];
  alreadyThere: ApprovedFinding[];
  /** Verified, but GitHub would not take the position. These go in the summary instead. */
  unattached: ApprovedFinding[];
}

const MAX_ATTEMPTS = 2;
/** Time for a review that GitHub is still storing to show up in the listing. */
const PAUSE_MS = 2000;

/** The snapshot the findings were verified against must still be the pull request's current state. */
export async function isCurrent(github: GitHubPort, snapshot: ReviewSnapshot, baseRef: string): Promise<boolean> {
  const now = await github.pullRequest();
  if (now.state !== "open" || now.headSha !== snapshot.headSha || now.baseRef !== baseRef) return false;
  // The target branch may move on. It only matters if that changes what the pull request is compared with.
  return (
    now.baseSha === snapshot.baseSha || (await github.mergeBase(now.baseSha, now.headSha)) === snapshot.mergeBaseSha
  );
}

/** What is a duplicate was decided before, with the code at hand. This only asks whether this very comment has arrived. */
const isKnown = (f: ApprovedFinding, known: KnownFinding[]): boolean =>
  known.some((k) => k.fingerprint === f.fingerprint);

/**
 * GitHub is the record of what was published. Before every attempt, including the one after a
 * timeout, the existing comments are read again and only missing findings are sent.
 */
export async function publishFindings(
  github: GitHubPort,
  snapshot: ReviewSnapshot,
  findings: ApprovedFinding[],
  evidence: EvidenceStoreView,
  bot: string,
  pauseMs = PAUSE_MS,
): Promise<PublicationResult> {
  const alreadyThere: ApprovedFinding[] = [];
  const posted: ApprovedFinding[] = [];
  const unattached: ApprovedFinding[] = [];
  let missing = findings;
  /** Attempts in a row that GitHub did not answer and that turned out not to have arrived. */
  let lost = 0;
  let sent = false;
  let reconcile = true;
  let alone = false;
  while (missing.length > 0) {
    if (reconcile) {
      const known = knownFindings(await github.reviewComments(), bot);
      const present = missing.filter((f) => isKnown(f, known));
      // At first these are from earlier reviews. After a timeout they are our own.
      (sent ? posted : alreadyThere).push(...present);
      if (present.length > 0) lost = 0;
      missing = missing.filter((f) => !present.includes(f));
      reconcile = false;
      if (missing.length === 0) break;
      if (lost >= MAX_ATTEMPTS) throw new GitHubError("GitHub did not confirm the review", "ambiguous", null);
    }
    const batch = alone ? missing.slice(0, 1) : missing;
    sent = true;
    try {
      await github.createReview(
        snapshot.headSha,
        `Deep Review: ${batch.length} verified finding${batch.length === 1 ? "" : "s"}.`,
        batch.map((f) => ({
          path: f.anchor.path,
          line: f.anchor.line,
          side: f.anchor.side,
          body: renderFinding(f, evidence, snapshot.headSha),
        })),
      );
      posted.push(...batch);
      lost = 0;
    } catch (error) {
      if (!(error instanceof GitHubError)) throw error;
      if (error.status === 422) {
        // One position that GitHub calculates differently makes it refuse the whole review. Sent one by one,
        // only the finding with that position is left without a comment.
        if (batch.length > 1) {
          alone = true;
          continue;
        }
        unattached.push(...batch);
      } else if (error.outcome === "rejected") throw error;
      else {
        lost++;
        reconcile = true;
        await Bun.sleep(pauseMs);
        continue;
      }
    }
    missing = missing.filter((f) => !batch.includes(f));
  }
  return { posted, alreadyThere, unattached };
}

/**
 * Notes what became of a finding in the comment itself, then resolves the thread. GitHub only lets a workflow
 * token resolve threads when it also has `contents: write`, so without that the note is all there is.
 */
export async function publishFollowUps(
  github: GitHubPort,
  { fixed, decided, answers }: FollowUps,
  headSha: string,
): Promise<{ marked: number; resolved: number }> {
  const done = [
    ...fixed.map(({ finding, reason }) => ({
      finding,
      note: `**Fixed in ${headSha.slice(0, 7)}.** ${safeInline(reason, 300)}`,
      how: { fixed: headSha },
    })),
    ...decided.map(({ finding, kind, author }) => ({
      finding,
      note: `**${CLOSING[kind]}**, decided by ${safeCode(author)}.`,
      how: { closed: kind as Closed },
    })),
    ...answers
      .filter((a) => a.withdrawn)
      .map(({ finding, reason }) => ({
        finding,
        note: `**Withdrawn after a reply.** ${safeInline(reason, 300)}`,
        how: { closed: "withdrawn" as const },
      })),
  ];
  const open = answers.filter((a) => !a.withdrawn);
  if (done.length + open.length === 0) return { marked: 0, resolved: 0 };
  const [comments, threads] = await Promise.all([github.reviewComments(), github.reviewThreads().catch(() => [])]);
  let marked = 0;
  let resolved = 0;
  for (const { finding, argument, reason } of open) {
    const comment = comments.find((c) => c.id === finding.commentId);
    const body =
      comment &&
      markHeard(
        comment.body,
        `**Checked again after the reply from ${safeCode(argument.author)}.** It stays open: ${safeInline(reason, 300)}`,
        argument.id,
      );
    if (body) await github.updateReviewComment(finding.commentId, body).catch(ignoreRefusal);
  }
  for (const { finding, note, how } of done) {
    const comment = comments.find((c) => c.id === finding.commentId);
    const body = comment && markDone(comment.body, note, how);
    if (!body) continue;
    try {
      // Setting the same text twice changes nothing, so this needs no reconciliation.
      await github.updateReviewComment(finding.commentId, body);
      marked++;
      const thread = threads.find((t) => t.commentId === finding.commentId);
      if (thread && !thread.resolved) {
        await github.resolveThread(thread.id);
        resolved++;
      }
    } catch (error) {
      ignoreRefusal(error);
    }
  }
  return { marked, resolved };
}

/** A note that could not be written is tried again by the next review. */
function ignoreRefusal(error: unknown): void {
  if (!(error instanceof GitHubError)) throw error;
}

/**
 * Returns the artifact's number, or null when GitHub did not take it. GitHub Enterprise Server does not have
 * artifacts, and a preview can change, so the review does not depend on it.
 */
export async function publishWalkthrough(
  github: GitHubPort,
  body: string,
  headSha: string,
  telemetry: Telemetry,
): Promise<number | null> {
  try {
    // Sending it again only adds a version, so there is nothing to reconcile after a timeout.
    return await github.putArtifact(ARTIFACT_NAME, body, headSha);
  } catch (error) {
    ignoreRefusal(error);
    telemetry.log("warn", "the walkthrough was not published", { reason: (error as GitHubError).message });
    return null;
  }
}

/** One summary comment per pull request, updated in place. */
export async function publishSummary(github: GitHubPort, body: string, bot: string, pauseMs = PAUSE_MS): Promise<void> {
  const existing = previousSummary(await github.issueComments(), bot);
  if (existing) return github.updateIssueComment(existing.id, body);
  try {
    await github.createIssueComment(body);
  } catch (error) {
    if (!(error instanceof GitHubError) || error.outcome === "rejected") throw error;
    await Bun.sleep(pauseMs);
    const after = previousSummary(await github.issueComments(), bot);
    if (!after) await github.createIssueComment(body);
  }
}
