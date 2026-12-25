import type { Side } from "../contracts.ts";

export interface PullRequest {
  number: number;
  title: string;
  body: string;
  state: "open" | "closed";
  draft: boolean;
  baseRef: string;
  baseSha: string;
  headSha: string;
  baseRepoId: number;
  /** Null when the fork was deleted. */
  headRepoId: number | null;
  labels: string[];
}

export interface Comment {
  id: number;
  author: string;
  body: string;
}

export interface InlineComment {
  path: string;
  line: number;
  side: Side;
  body: string;
}

/**
 * rejected   GitHub refused the request and nothing was created
 * ambiguous  the request may have been carried out
 */
export class GitHubError extends Error {
  constructor(
    message: string,
    readonly outcome: "rejected" | "ambiguous",
    readonly status: number | null,
  ) {
    super(message);
  }
}

export interface GitHubPort {
  pullRequest(): Promise<PullRequest>;
  mergeBase(base: string, head: string): Promise<string>;
  reviewComments(): Promise<Comment[]>;
  issueComments(): Promise<Comment[]>;
  createReview(commitSha: string, body: string, comments: InlineComment[]): Promise<void>;
  createIssueComment(body: string): Promise<void>;
  updateIssueComment(id: number, body: string): Promise<void>;
}
