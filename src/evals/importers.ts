import { mkdir, readdir } from "node:fs/promises";
import { join } from "node:path";
import * as z from "zod/v4";
import { CaseSchema, type CaseFile } from "./harness.ts";

/** What GitHub knows about a pull request. */
export interface PullRequestFacts {
  title: string;
  body: string;
  base: string;
  head: string;
}
export interface Lookup {
  pullRequest(repository: string, number: number): Promise<PullRequestFacts>;
  mergeBase(repository: string, base: string, head: string): Promise<string>;
}

type Defect = CaseFile["defects"][number];
interface Draft {
  id: string;
  repository: string;
  title: string;
  body: string;
  base: string;
  head: string;
  defects: Defect[];
  tags: string[];
}

const sha = z.string().regex(/^[0-9a-f]{40}$/);
const nwo = z.string().regex(/^[\w.-]+\/[\w.-]+$/);
const NOTE_LIMIT = 2000;

function severity(raw: string | null | undefined): Defect["severity"] {
  const s = raw?.toLowerCase() ?? "";
  if (/crit|blocker/.test(s)) return "critical";
  if (/high|major/.test(s)) return "high";
  return /low|minor|nit|trivial|info/.test(s) ? "low" : "medium";
}

async function json<T>(path: string, schema: z.ZodType<T>): Promise<T> {
  const file = Bun.file(path);
  if (!(await file.exists())) throw new Error(`${path} does not exist`);
  const parsed = schema.safeParse(await file.json());
  if (!parsed.success) throw new Error(`${path} does not have the expected format: ${z.prettifyError(parsed.error)}`);
  return parsed.data;
}

/** https://github.com/review-bench/reviewbench: corpus/manifest.json and golden/ */
async function* reviewBench(dir: string): AsyncGenerator<Draft, void> {
  const Manifest = z.array(
    z.object({
      nwo,
      pr_number: z.int(),
      base: sha,
      head: sha,
      title: z.string(),
      body: z.string().nullish(),
      language: z.string().nullish(),
    }),
  );
  const Golden = z.object({
    findings: z.array(
      z.object({
        file: z.string().nullish(),
        start_line: z.int().nullish(),
        end_line: z.int().nullish(),
        message: z.string(),
        tp_fp: z.string(),
        severity: z.string().nullish(),
        scope: z.string().nullish(),
      }),
    ),
  });
  for (const pr of await json(join(dir, "corpus/manifest.json"), Manifest)) {
    const key = `${pr.nwo.replace("/", "_")}_${pr.pr_number}-${pr.head.slice(0, 8)}`;
    const { findings } = await json(join(dir, "golden", `${key}.json`), Golden);
    yield {
      id: key,
      // Copies that still have the commits of pull requests whose branch is gone.
      repository: `review-bench/${pr.nwo.replace("/", "_")}`,
      title: pr.title,
      body: pr.body ?? "",
      base: pr.base,
      head: pr.head,
      // Refuted findings, and defects that the pull request did not cause, are not expected.
      defects: findings
        .filter((f) => f.tp_fp === "tp" && f.scope !== "pre-existing")
        .map((f) => defect(f.file, f.start_line, f.end_line, f.severity, f.message)),
      tags: pr.language ? [pr.language.toLowerCase()] : [],
    };
  }
}

/** https://github.com/withmartian/code-review-benchmark: offline/golden_comments/. Neither commits nor lines. */
async function* martian(dir: string, lookup: Lookup): AsyncGenerator<Draft, void> {
  const Golden = z.array(
    z.object({
      pr_title: z.string(),
      url: z.string(),
      comments: z.array(
        z.object({ comment: z.string(), severity: z.string().nullish(), category: z.string().nullish() }),
      ),
    }),
  );
  const from = join(dir, "offline/golden_comments");
  for (const name of (await readdir(from)).filter((n) => n.endsWith(".json")).sort()) {
    for (const pr of await json(join(from, name), Golden)) {
      const m = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/.exec(pr.url);
      if (!m) throw new Error(`${name}: not a pull request address`);
      const facts = await lookup.pullRequest(m[1]!, Number(m[2]));
      yield {
        id: `${m[1]!.replace("/", "_")}_${m[2]}`,
        repository: m[1]!,
        title: pr.pr_title,
        body: facts.body,
        base: facts.base,
        head: facts.head,
        defects: pr.comments.map((c) => defect(null, null, null, c.severity, c.comment)),
        tags: [name.replace(/\.json$/, "")],
      };
    }
  }
}

/** https://huggingface.co/datasets/foundry-ai/swe-prbench: prs.jsonl and annotations/ */
async function* swePrBench(dir: string): AsyncGenerator<Draft, void> {
  const Row = z.object({
    task_id: z.string().regex(/^[\w.-]+$/),
    repo: nwo,
    language: z.string().nullish(),
    base_commit: sha,
    head_commit: sha,
    title: z.string().nullish(),
    description: z.string().nullish(),
  });
  const Notes = z.object({
    comments: z.array(
      z.object({
        body: z.string(),
        file: z.string().nullish(),
        line: z.int().nullish(),
        is_initiating_comment: z.boolean().default(true),
      }),
    ),
  });
  for (const line of (await Bun.file(join(dir, "prs.jsonl")).text()).split("\n")) {
    if (!line.trim()) continue;
    const pr = Row.parse(JSON.parse(line));
    const { comments } = await json(join(dir, "annotations", `${pr.task_id}_human.json`), Notes);
    yield {
      id: pr.task_id,
      repository: pr.repo,
      title: pr.title ?? pr.task_id,
      body: pr.description ?? "",
      base: pr.base_commit,
      head: pr.head_commit,
      // Replies continue a thread that is already counted. People do not rate their comments.
      defects: comments.filter((c) => c.is_initiating_comment).map((c) => defect(c.file, c.line, c.line, null, c.body)),
      tags: pr.language ? [pr.language.toLowerCase()] : [],
    };
  }
}

function defect(
  path: string | null | undefined,
  start: number | null | undefined,
  end: number | null | undefined,
  rating: string | null | undefined,
  note: string,
): Defect {
  const placed = path && start && start > 0;
  return {
    ...(placed ? { path, lines: [start, Math.max(start, end ?? start)] as [number, number] } : {}),
    side: "RIGHT",
    severity: severity(rating),
    note: note.slice(0, NOTE_LIMIT),
  };
}

export const FORMATS = { reviewbench: reviewBench, martian, "swe-prbench": swePrBench } as const;
export type Format = keyof typeof FORMATS;

/**
 * Writes cases that name a repository and two commits. The code itself is fetched when the case runs, so no
 * third-party source is copied. Pull requests that cannot be found any more are reported and left out.
 */
export async function importBenchmark(
  format: Format,
  input: string,
  output: string,
  limit: number,
  lookup: Lookup,
  onSkip: (id: string, reason: string) => void,
): Promise<number> {
  let written = 0;
  const drafts = FORMATS[format](input, lookup);
  while (written < limit) {
    const { value: draft, done } = await drafts.next();
    if (done) break;
    let base: string;
    try {
      // Benchmarks often record the tip of the target branch. A pull request is compared with the merge base.
      base = await lookup.mergeBase(draft.repository, draft.base, draft.head);
    } catch (error) {
      onSkip(draft.id, error instanceof Error ? error.message : "not found");
      continue;
    }
    const file: CaseFile = CaseSchema.parse({
      description: `Imported from ${format}`,
      tags: [format, ...draft.tags],
      source: { repository: draft.repository, base, head: draft.head },
      pullRequest: { title: draft.title, body: draft.body },
      defects: draft.defects,
    });
    const dir = join(output, draft.id.replace(/[^\w.-]/g, "_"));
    await mkdir(dir, { recursive: true });
    await Bun.write(join(dir, "case.json"), `${JSON.stringify(file, null, 2)}\n`);
    written++;
  }
  return written;
}
