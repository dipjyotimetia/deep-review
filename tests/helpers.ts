import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { git } from "../src/evals/harness.ts";
import type { ApprovedFinding, ChangeUnit, Verdict } from "../src/contracts.ts";
import { GitHubError, type Comment, type GitHubPort, type InlineComment, type PullRequest, type ReviewThread } from "../src/github/port.ts";

export type Files = Record<string, string | null>;

export class TestRepo {
  private constructor(readonly path: string) {}

  static async create(files: Files): Promise<TestRepo> {
    const repo = new TestRepo(await mkdtemp(join(tmpdir(), "deep-review-test-")));
    await git(repo.path, "init", "-q", "-b", "main");
    await repo.commit(files);
    return repo;
  }

  async commit(files: Files): Promise<string> {
    for (const [path, content] of Object.entries(files)) {
      const target = join(this.path, path);
      if (content === null) await rm(target);
      else {
        await mkdir(dirname(target), { recursive: true });
        await writeFile(target, content);
      }
    }
    await git(this.path, "add", "-A", "-f");
    await git(this.path, "commit", "-q", "--allow-empty", "-m", "change");
    return git(this.path, "rev-parse", "HEAD");
  }

  git = (...args: string[]) => git(this.path, ...args);
  dispose = () => rm(this.path, { recursive: true, force: true });
}

export const BOT = "github-actions[bot]";

/** GitHub in memory, with switches for the failures that matter. */
export class FakeGitHub implements GitHubPort {
  inline: (Comment & InlineComment)[] = [];
  comments: Comment[] = [];
  reviews = 0;
  /** Consumed one per createReview call. "lost" stores the review and then drops the connection. */
  failures: ("lost" | "down" | "invalid")[] = [];
  /** GitHub refuses a whole review for one bad position. */
  badLine: ((c: InlineComment) => boolean) | null = null;
  beforeSecondRead: (() => void) | null = null;
  private reads = 0;
  private nextId = 1;

  constructor(
    readonly pr: PullRequest,
    private readonly findMergeBase: (base: string, head: string) => Promise<string>,
  ) {}

  async pullRequest() {
    if (++this.reads === 2) this.beforeSecondRead?.();
    return { ...this.pr };
  }
  mergeBase = (base: string, head: string) => this.findMergeBase(base, head);
  reviewComments = async () => [...this.inline];
  /** Comments on other pull requests. */
  elsewhere: Comment[] = [];
  recentReviewComments = async () => [...this.elsewhere, ...this.inline.map((c) => ({ ...c, pullRequest: this.pr.number }))];
  issueComments = async () => [...this.comments];
  async createReview(_sha: string, _body: string, comments: InlineComment[]) {
    const failure = this.failures.shift();
    if (failure === "invalid" || (this.badLine && comments.some(this.badLine))) throw new GitHubError("unprocessable", "rejected", 422);
    if (failure === "down") throw new GitHubError("bad gateway", "ambiguous", 502);
    this.reviews++;
    for (const c of comments) this.inline.push({ ...c, id: this.nextId++, author: BOT });
    if (failure === "lost") throw new GitHubError("timeout", "ambiguous", null);
  }
  async createIssueComment(body: string) {
    this.comments.push({ id: this.nextId++, author: BOT, body });
  }
  reply(to: number, body: string, trusted = true, author = "dana") {
    this.inline.push({ id: this.nextId++, author, body, replyTo: to, trusted, path: "", line: 0, side: "RIGHT" });
  }
  resolved: string[] = [];
  mayResolve = true;
  async updateReviewComment(id: number, body: string) {
    this.inline.find((c) => c.id === id)!.body = body;
  }
  async reviewThreads(): Promise<ReviewThread[]> {
    return this.inline.filter((c) => c.replyTo === undefined).map((c) => ({ id: `T${c.id}`, commentId: c.id, resolved: this.resolved.includes(`T${c.id}`) }));
  }
  async resolveThread(id: string) {
    if (!this.mayResolve) throw new GitHubError("forbidden", "rejected", null);
    this.resolved.push(id);
  }
  async updateIssueComment(id: number, body: string) {
    this.comments.find((c) => c.id === id)!.body = body;
  }
}

export const verdict = (over: Partial<Verdict> = {}): Verdict => ({
  verdict: "accept",
  technical_correctness: 95,
  evidence_sufficiency: 95,
  regression_relevance: 100,
  actionability: 90,
  present_in_base: "no",
  verified_severity: "high",
  supporting_evidence_ids: ["E-001"],
  contradicting_evidence_ids: [],
  missing_evidence: [],
  unresolved_assumptions: [],
  decision_reason: "shown",
  ...over,
});

export const finding = (over: Partial<ApprovedFinding> = {}): ApprovedFinding => ({
  id: "F-001",
  origin: "llm",
  deterministicProof: false,
  unitId: "U-001",
  category: "correctness",
  severity: "high",
  title: "Total ignores the discount",
  claim: "The discount is computed and never subtracted.",
  triggerCondition: "An order has a discount.",
  impact: "The customer pays too much.",
  rootCause: "The subtraction was removed.",
  remediation: "Subtract the discount.",
  anchorEvidenceId: "E-001",
  anchorQuote: "return total",
  evidenceIds: ["E-001"],
  symbols: [],
  assumptions: [],
  anchor: { path: "a.ts", line: 10, side: "RIGHT", text: "  return total" },
  symbol: "total",
  priority: 0,
  verdict: verdict(),
  evidenceLevel: "E3",
  judgements: 1,
  judges: ["anthropic/strong"],
  finalSeverity: "high",
  quality: 95,
  fingerprint: "0".repeat(32),
  ...over,
});

export const unit = (over: Partial<ChangeUnit> = {}): ChangeUnit => ({
  id: "U-001",
  key: "0123456789ab",
  path: "a.ts",
  oldPath: "a.ts",
  language: "typescript",
  symbol: "f",
  symbolKind: "function_declaration",
  changeType: "modified",
  oldRanges: [],
  newRanges: [],
  headExtent: null,
  baseExtent: null,
  addedLines: [],
  removedLines: [],
  dependencies: [],
  riskFactors: [],
  riskScore: 0,
  categories: ["correctness"],
  ...over,
});
