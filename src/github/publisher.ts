import type { ApprovedFinding, ReviewSnapshot } from "../contracts.ts";
import { sameIssue } from "../ranking/dedupe.ts";
import { issueOf } from "../orchestrator/pipeline.ts";
import type { EvidenceStoreView } from "../telemetry/report.ts";
import { knownFindings, previousSummary, type KnownFinding } from "./metadata.ts";
import { GitHubError, type GitHubPort } from "./port.ts";
import { renderFinding } from "./render.ts";

export interface PublicationResult {
  posted: ApprovedFinding[];
  alreadyThere: ApprovedFinding[];
  /** Verified, but GitHub would not take the position. These go in the summary instead. */
  unattached: ApprovedFinding[];
}

const MAX_ROUNDS = 2;
/** Time for a review that GitHub is still storing to show up in the listing. */
const PAUSE_MS = 2000;

/** The snapshot the findings were verified against must still be the pull request's current state. */
export async function isCurrent(github: GitHubPort, snapshot: ReviewSnapshot, baseRef: string): Promise<boolean> {
  const now = await github.pullRequest();
  if (now.state !== "open" || now.headSha !== snapshot.headSha || now.baseRef !== baseRef) return false;
  // The target branch may move on. It only matters if that changes what the pull request is compared with.
  return now.baseSha === snapshot.baseSha || (await github.mergeBase(now.baseSha, now.headSha)) === snapshot.mergeBaseSha;
}

const isKnown = (f: ApprovedFinding, known: KnownFinding[]): boolean =>
  known.some((k) => k.fingerprint === f.fingerprint || sameIssue(k, issueOf(f)));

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
  let sent: ApprovedFinding[] = [];
  let missing = findings;
  for (let round = 1; ; round++) {
    if (missing.length === 0) return { posted: sent, alreadyThere, unattached: [] };
    const known = knownFindings(await github.reviewComments(), bot);
    const present = missing.filter((f) => isKnown(f, known));
    // On the first round these are from earlier reviews. After a timeout they are our own.
    if (round === 1) alreadyThere.push(...present);
    else sent = [...sent, ...present];
    missing = missing.filter((f) => !present.includes(f));
    if (missing.length === 0) return { posted: sent, alreadyThere, unattached: [] };
    if (round > MAX_ROUNDS) throw new GitHubError("GitHub did not confirm the review", "ambiguous", null);

    try {
      await github.createReview(
        snapshot.headSha,
        `Deep Review: ${missing.length} verified finding${missing.length === 1 ? "" : "s"}.`,
        missing.map((f) => ({ path: f.anchor.path, line: f.anchor.line, side: f.anchor.side, body: renderFinding(f, evidence) })),
      );
      return { posted: [...sent, ...missing], alreadyThere, unattached: [] };
    } catch (error) {
      if (!(error instanceof GitHubError)) throw error;
      // 422 refuses the whole review, for example because GitHub calculated the diff differently.
      if (error.status === 422) return { posted: sent, alreadyThere, unattached: missing };
      if (error.outcome === "rejected") throw error;
      await Bun.sleep(pauseMs);
    }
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
