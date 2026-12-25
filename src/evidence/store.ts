import type { Evidence, EvidenceKind, Revision } from "../contracts.ts";
import type { GitRepo } from "../git/repo.ts";
import { sha256 } from "../security/hash.ts";
import { redactSecrets, revealInvisible } from "../security/text.ts";

export interface EvidenceRequest {
  kind: EvidenceKind;
  path: string;
  revision: Revision;
  startLine: number;
  endLine: number;
  symbol: string;
}

/**
 * The only source of file paths, line ranges and commits in the system.
 * Models see and return IDs. This class turns IDs back into locations.
 */
export class EvidenceStore {
  private readonly byId = new Map<string, Evidence>();
  private readonly byRange = new Map<string, Evidence>();

  constructor(
    private readonly repo: GitRepo,
    readonly shas: Record<Revision, string>,
    private readonly redact: boolean,
  ) {}

  /** Null when the range does not exist at that revision. */
  async add(request: EvidenceRequest): Promise<Evidence | null> {
    const content = await this.slice(request.revision, request.path, request.startLine, request.endLine);
    if (content === null) return null;
    const endLine = request.startLine + content.split("\n").length - 1;
    const key = `${request.revision}:${request.path}:${request.startLine}-${endLine}`;
    const existing = this.byRange.get(key);
    if (existing) return existing;
    const evidence: Evidence = {
      ...request,
      endLine,
      id: `E-${String(this.byId.size + 1).padStart(3, "0")}`,
      commitSha: this.shas[request.revision],
      contentHash: `sha256:${sha256(content)}`,
      content,
    };
    this.byId.set(evidence.id, evidence);
    this.byRange.set(key, evidence);
    return evidence;
  }

  get(id: string): Evidence | undefined {
    return this.byId.get(id);
  }

  /** Reads the range again from the commit and compares hashes. */
  async verify(id: string): Promise<boolean> {
    const e = this.byId.get(id);
    if (!e) return false;
    const now = await this.slice(e.revision, e.path, e.startLine, e.endLine);
    return now !== null && `sha256:${sha256(now)}` === e.contentHash;
  }

  /** What a model is shown for a piece of source. */
  display = (text: string): string => revealInvisible(this.redact ? redactSecrets(text) : text);

  private async slice(revision: Revision, path: string, start: number, end: number): Promise<string | null> {
    const text = await this.repo.read(this.shas[revision], path);
    if (text === null || start < 1) return null;
    const lines = text.split("\n");
    if (lines.at(-1) === "") lines.pop();
    if (start > lines.length) return null;
    return lines.slice(start - 1, Math.min(end, lines.length)).join("\n");
  }
}

/** Rough and deliberately high. The budget uses the provider's own count. */
export const estimateTokens = (text: string): number => Math.ceil(text.length / 2.8);

const HEADER_CHARS = 140;
const LINE_NUMBER_CHARS = 10;

/** An item as a model sees it, with its header and line numbers. For one short line they are most of it. */
export const evidenceTokens = ({ content }: Evidence): number =>
  Math.ceil((content.length + HEADER_CHARS + LINE_NUMBER_CHARS * content.split("\n").length) / 2.8);
