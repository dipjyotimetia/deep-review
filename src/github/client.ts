import { getOctokit } from "@actions/github";
import * as z from "zod/v4";
import {
  GitHubError,
  type Comment,
  type GitHubPort,
  type InlineComment,
  type PullRequest,
  type ReviewThread,
} from "./port.ts";

const READ_ATTEMPTS = 3;
const TIMEOUT_MS = 20_000;
const MAX_RECENT_PAGES = 3;
const INSIDERS: ReadonlySet<string> = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

/** Not in Octokit's types yet, so it is checked instead. */
const ArtifactReply = z.object({ number: z.int().positive() });

export class GitHubClient implements GitHubPort {
  private readonly octokit: ReturnType<typeof getOctokit>;
  private readonly target: { owner: string; repo: string };

  constructor(
    token: string,
    repository: string,
    private readonly number: number,
    baseUrl?: string,
  ) {
    const [owner, repo, ...rest] = repository.split("/");
    if (!owner || !repo || rest.length > 0) throw new Error(`Not an owner/name repository: ${repository}`);
    this.target = { owner, repo };
    this.octokit = getOctokit(token, baseUrl ? { baseUrl } : {});
  }

  async pullRequest(): Promise<PullRequest> {
    const { data } = await this.read((request) =>
      this.octokit.rest.pulls.get({ ...this.target, pull_number: this.number, request }),
    );
    return {
      number: data.number,
      title: data.title,
      body: data.body ?? "",
      author: data.user?.login ?? "",
      authorTrusted: INSIDERS.has(data.author_association ?? ""),
      state: data.state,
      draft: data.draft ?? false,
      baseRef: data.base.ref,
      baseSha: data.base.sha,
      headSha: data.head.sha,
      baseRepoId: data.base.repo.id,
      headRepoId: data.head.repo?.id ?? null,
      labels: data.labels.map((l) => l.name),
      // Unknown counts as public, which is the careful answer.
      isPublic: data.base.repo.private !== true,
    };
  }

  async mergeBase(base: string, head: string): Promise<string> {
    const { data } = await this.read((request) =>
      this.octokit.rest.repos.compareCommitsWithBasehead({
        ...this.target,
        basehead: `${base}...${head}`,
        per_page: 1,
        request,
      }),
    );
    return data.merge_base_commit.sha;
  }

  reviewComments(): Promise<Comment[]> {
    return this.all((page, request) =>
      this.octokit.rest.pulls.listReviewComments({
        ...this.target,
        pull_number: this.number,
        per_page: 100,
        page,
        request,
      }),
    );
  }

  recentReviewComments(): Promise<Comment[]> {
    return this.all(
      (page, request) =>
        this.octokit.rest.pulls.listReviewCommentsForRepo({
          ...this.target,
          sort: "updated",
          direction: "desc",
          per_page: 100,
          page,
          request,
        }),
      MAX_RECENT_PAGES,
    );
  }

  issueComments(): Promise<Comment[]> {
    return this.all((page, request) =>
      this.octokit.rest.issues.listComments({
        ...this.target,
        issue_number: this.number,
        per_page: 100,
        page,
        request,
      }),
    );
  }

  async createReview(commitSha: string, body: string, comments: InlineComment[]): Promise<void> {
    await this.write((request) =>
      this.octokit.rest.pulls.createReview({
        ...this.target,
        pull_number: this.number,
        commit_id: commitSha,
        event: "COMMENT",
        body,
        comments,
        request,
      }),
    );
  }

  async createIssueComment(body: string): Promise<void> {
    await this.write((request) =>
      this.octokit.rest.issues.createComment({ ...this.target, issue_number: this.number, body, request }),
    );
  }

  async updateIssueComment(id: number, body: string): Promise<void> {
    await this.write((request) =>
      this.octokit.rest.issues.updateComment({ ...this.target, comment_id: id, body, request }),
    );
  }

  async updateReviewComment(id: number, body: string): Promise<void> {
    await this.write((request) =>
      this.octokit.rest.pulls.updateReviewComment({ ...this.target, comment_id: id, body, request }),
    );
  }

  /** Threads only exist in the GraphQL API. */
  async reviewThreads(): Promise<ReviewThread[]> {
    const out: ReviewThread[] = [];
    for (let after: string | null = null; ;) {
      const page: ThreadsPage = await this.read((request) =>
        this.octokit.graphql<ThreadsPage>(THREADS, { ...this.target, number: this.number, after, request }),
      );
      const { nodes, pageInfo } = page.repository.pullRequest.reviewThreads;
      for (const t of nodes) {
        const commentId = t.comments.nodes[0]?.databaseId;
        if (commentId) out.push({ id: t.id, commentId, resolved: t.isResolved, resolvedBy: t.resolvedBy?.login });
      }
      if (!pageInfo.hasNextPage) return out;
      after = pageInfo.endCursor;
    }
  }

  async resolveThread(id: string): Promise<void> {
    await this.write((request) =>
      this.octokit.graphql("mutation($id: ID!) { resolveReviewThread(input: { threadId: $id }) { thread { id } } }", {
        id,
        request,
      }),
    );
  }

  /**
   * In public preview, so Octokit has no method for it yet.
   * https://docs.github.com/en/rest/pulls/artifacts#create-or-update-a-pull-request-artifact
   */
  async putArtifact(name: string, body: string, commitSha: string): Promise<number> {
    const reply: { data: unknown } = await this.write((request) =>
      this.octokit.request("PUT /repos/{owner}/{repo}/pulls/{pull_number}/artifacts/{name}", {
        ...this.target,
        pull_number: this.number,
        name,
        type: "generic",
        body,
        commit_oid: commitSha,
        request,
      }),
    );
    const artifact = ArtifactReply.safeParse(reply.data);
    if (!artifact.success) throw new GitHubError("GitHub gave an unexpected reply", "ambiguous", null);
    return artifact.data.number;
  }

  private async all(
    fetchPage: (
      page: number,
      request: { signal: AbortSignal },
    ) => Promise<{
      data: {
        id: number;
        body?: string | null;
        user: { login: string; type?: string } | null;
        author_association?: string;
        in_reply_to_id?: number;
        pull_request_url?: string;
        reactions?: { "+1": number; "-1": number };
      }[];
    }>,
    maxPages = Infinity,
  ): Promise<Comment[]> {
    const out: Comment[] = [];
    for (let page = 1; ; page++) {
      const { data } = await this.read((request) => fetchPage(page, request));
      for (const c of data) {
        const pullRequest = Number(/\/pulls\/(\d+)$/.exec(c.pull_request_url ?? "")?.[1]);
        out.push({
          id: c.id,
          author: c.user?.login ?? "",
          body: c.body ?? "",
          reactions: { up: c.reactions?.["+1"] ?? 0, down: c.reactions?.["-1"] ?? 0 },
          ...(c.in_reply_to_id === undefined ? {} : { replyTo: c.in_reply_to_id }),
          ...(pullRequest > 0 ? { pullRequest } : {}),
          trusted: c.user?.type === "User" && INSIDERS.has(c.author_association ?? ""),
        });
      }
      if (data.length < 100 || page >= maxPages) return out;
    }
  }

  /** Reads can be repeated safely. */
  private async read<T>(run: (request: { signal: AbortSignal }) => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await run({ signal: AbortSignal.timeout(TIMEOUT_MS) });
      } catch (error) {
        const failure = toGitHubError(error);
        if (failure.outcome === "rejected" && failure.status !== 429) throw failure;
        if (attempt >= READ_ATTEMPTS) throw failure;
        await Bun.sleep(500 * 2 ** attempt);
      }
    }
  }

  /** Writes are attempted once. The publisher looks at what exists before it decides to try again. */
  private async write<T>(run: (request: { signal: AbortSignal }) => Promise<T>): Promise<T> {
    try {
      return await run({ signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch (error) {
      throw toGitHubError(error);
    }
  }
}

interface ThreadsPage {
  repository: {
    pullRequest: {
      reviewThreads: {
        nodes: {
          id: string;
          isResolved: boolean;
          resolvedBy: { login: string } | null;
          comments: { nodes: { databaseId: number | null }[] };
        }[];
        pageInfo: { hasNextPage: boolean; endCursor: string | null };
      };
    };
  };
}

const THREADS = `query($owner: String!, $repo: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      reviewThreads(first: 100, after: $after) {
        nodes { id isResolved resolvedBy { login } comments(first: 1) { nodes { databaseId } } }
        pageInfo { hasNextPage endCursor }
      }
    }
  }
}`;

function toGitHubError(error: unknown): GitHubError {
  const status = error instanceof Error && "status" in error && typeof error.status === "number" ? error.status : null;
  // GraphQL answers with status 200 and a list of errors.
  if (error instanceof Error && error.name === "GraphqlResponseError")
    return new GitHubError("GitHub refused the query", "rejected", null);
  // Octokit reports a dropped connection or an abort as status 500.
  const outcome = status !== null && status >= 400 && status < 500 ? "rejected" : "ambiguous";
  return new GitHubError(`GitHub request failed${status ? ` (${status})` : ""}`, outcome, status);
}
