import type { Side } from "../contracts.ts";

export interface PullRequest {
  number: number;
  title: string;
  body: string;
  author: string;
  /** Owns the repository, belongs to its organisation or was invited to it. */
  authorTrusted: boolean;
  state: "open" | "closed";
  draft: boolean;
  baseRef: string;
  baseSha: string;
  headSha: string;
  baseRepoId: number;
  /** Null when the fork was deleted. */
  headRepoId: number | null;
  labels: string[];
  /** Anyone can read the repository. */
  isPublic: boolean;
}

export interface Comment {
  id: number;
  author: string;
  body: string;
  /** Anyone who can see the pull request can react, so these are only counted. */
  reactions?: { up: number; down: number };
  /** The comment that started the thread, when this is a reply. */
  replyTo?: number;
  /** Written by a person who owns the repository, belongs to its organisation or was invited to it. */
  trusted?: boolean;
  /** Only when the comments come from more than one pull request. */
  pullRequest?: number;
}

export interface ReviewThread {
  id: string;
  /** The comment that started it. */
  commentId: number;
  resolved: boolean;
  resolvedBy?: string | undefined;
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
  /** The latest ones in the whole repository. */
  recentReviewComments(): Promise<Comment[]>;
  issueComments(): Promise<Comment[]>;
  createReview(commitSha: string, body: string, comments: InlineComment[]): Promise<void>;
  createIssueComment(body: string): Promise<void>;
  updateIssueComment(id: number, body: string): Promise<void>;
  updateReviewComment(id: number, body: string): Promise<void>;
  reviewThreads(): Promise<ReviewThread[]>;
  resolveThread(id: string): Promise<void>;
  /** Creates or replaces our Markdown artifact with this name, for one commit. Returns its number in the pull request. */
  putArtifact(name: string, body: string, commitSha: string): Promise<number>;
}
