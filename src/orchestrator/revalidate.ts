import revalidatePrompt from "../../prompts/revalidate.md" with { type: "text" };
import { identifiers } from "../analysis/identifiers.ts";
import { languageOf } from "../analysis/languages.ts";
import { extractSymbols } from "../analysis/symbols.ts";
import { buildUnits } from "../analysis/units.ts";
import type { Config } from "../config/schema.ts";
import { RevalidationSchema, SEVERITY_RANK, type Evidence, type LineRange, type Revision } from "../contracts.ts";
import { parseDiff, type FileDiff } from "../diff/parser.ts";
import { EvidenceStore } from "../evidence/store.ts";
import type { GitRepo } from "../git/repo.ts";
import { serious, type KnownFinding } from "../github/metadata.ts";
import type { Argument } from "../github/replies.ts";
import type { ModelGateway } from "../models/gateway.ts";
import { roleSettings } from "../models/provider.ts";
import { Retriever } from "../retrieval/retriever.ts";
import { EvidenceRenderer, untrusted } from "../reviewers/prompt.ts";
import { pool } from "./control.ts";

const MAX_CHECKED = 15;
const MAX_LINES = 200;
const WINDOW = 25;
const MAX_USES = 4;

export interface FixedFinding {
  finding: KnownFinding;
  reason: string;
}

/** The outcome of a reply that gave a reason. */
export interface Answer {
  finding: KnownFinding;
  argument: Argument;
  /** The code shows that the reply is right and there never was a defect. */
  withdrawn: boolean;
  reason: string;
}

/** Collected one by one, so that they survive when the budget runs out halfway. */
export interface Rechecks {
  fixed: FixedFinding[];
  answers: Answer[];
}

interface Context {
  repo: GitRepo;
  headSha: string;
  gateway: ModelGateway;
  config: Config;
  excluded: (path: string) => boolean;
  /** Replies that have to be weighed, by comment. */
  arguments: ReadonlyMap<number, Argument>;
}

/** What happened to the pull request since one commit. Findings from the same review share it. */
interface Since {
  files: FileDiff[];
  changed: { path: string; symbol: string }[];
  store: EvidenceStore;
  retriever: Retriever;
  renderer: EvidenceRenderer;
}

/**
 * Looks at open findings again after a push or a reply. Without either there is nothing to ask. Only an answer
 * that cites code can close a finding. Any doubt or failure leaves the comment open.
 */
export async function recheck(open: KnownFinding[], ctx: Context, out: Rechecks): Promise<void> {
  const history = new Map<string, Since | null>();
  const questions: { finding: KnownFinding; evidence: Evidence[]; since: Since; argument: Argument | undefined }[] = [];
  // When there are too many to ask about, those that matter least wait for the next review.
  const rank = (f: KnownFinding) => (f.severity ? SEVERITY_RANK[f.severity] : SEVERITY_RANK.critical);
  for (const finding of open.toSorted((a, b) => rank(b) - rank(a))) {
    const argument = ctx.arguments.get(finding.commentId);
    if (!finding.head || (finding.head === ctx.headSha && !argument)) continue;
    if (!history.has(finding.head)) history.set(finding.head, await whatChanged(finding.head, ctx));
    const since = history.get(finding.head);
    if (!since) continue;
    const file = since.files.find((f) => f.oldPath === finding.path);
    // On the left side the path is from before the pull request, and the code it names is already gone.
    // For a serious finding, somebody has to look whether the code only moved.
    if (file?.status === "deleted" && finding.side === "RIGHT" && !serious(finding)) {
      out.fixed.push({ finding, reason: "The file was removed." });
      continue;
    }
    const evidence = await relevantCode(finding, file, since, ctx, argument);
    if (evidence && questions.length < MAX_CHECKED) questions.push({ finding, evidence, since, argument });
  }
  const answers: (Answered | undefined)[] = questions.map(() => undefined);
  let failure: { error: unknown } | null = null;
  await pool([...questions.entries()], ctx.config.budget["max-concurrency"], async ([i, q]) => {
    try {
      answers[i] = await decide(q.finding, q.evidence, q.since, ctx, q.argument);
    } catch (error) {
      failure ??= { error };
    }
  });
  for (const [i, { finding, argument }] of questions.entries()) {
    const answer = answers[i];
    if (answer?.status === "fixed") out.fixed.push({ finding, reason: answer.reason });
    else if (answer && argument)
      out.answers.push({ finding, argument, withdrawn: answer.status === "withdrawn", reason: answer.reason });
  }
  // What was answered before counts. The caller reports that the rest was not.
  if (failure) throw (failure as { error: unknown }).error;
}

type Answered = { status: "fixed" | "withdrawn" | "open"; reason: string };

/**
 * A closed comment is not looked at again, so one model's word is not enough to close a serious one. The second
 * model has to come to the same answer by itself.
 */
async function decide(
  finding: KnownFinding,
  evidence: Evidence[],
  since: Since,
  ctx: Context,
  argument: Argument | undefined,
): Promise<Answered> {
  const first = await ask(finding, evidence, since, ctx, argument, ctx.config.models.judge);
  if (first.status === "open" || !serious(finding)) return first;
  const second = await ask(finding, evidence, since, ctx, argument, ctx.config.models.escalation);
  return second.status === first.status ? first : { status: "open", reason: second.reason };
}

async function whatChanged(then: string, { repo, headSha, config, excluded }: Context): Promise<Since | null> {
  // A force push can make the old commit disappear.
  if (!(await repo.tryFetch(then))) return null;
  const files = parseDiff(await repo.diff(then, headSha)).filter((f) => !f.binary);
  const changed: Since["changed"] = [];
  for (const file of files.filter((f) => !excluded(f.newPath))) {
    for (const unit of await buildUnits(file, repo, then, headSha))
      changed.push({ path: file.oldPath, symbol: unit.symbol });
  }
  const store = new EvidenceStore(repo, { base: then, head: headSha }, config.security["redact-secrets"]);
  return {
    files,
    changed,
    store,
    retriever: new Retriever(repo, store, config.context, { near: files.map((f) => f.newPath), excluded }),
    renderer: new EvidenceRenderer(store, files),
  };
}

/** Null when nothing that the finding depends on has changed, and nobody argued about it. */
async function relevantCode(
  f: KnownFinding,
  file: FileDiff | undefined,
  since: Since,
  { repo, headSha, excluded }: Context,
  argument?: Argument,
): Promise<Evidence[] | null> {
  const path = file?.newPath ?? f.path;
  const [then, now] = await Promise.all([repo.read(since.store.shas.base, f.path), repo.read(headSha, path)]);
  const own = f.symbol.split(".").at(-1)!;
  const extent = async (text: string | null, language: string): Promise<LineRange | null> => {
    if (text === null) return null;
    const symbols = await extractSymbols(text, language);
    const symbol = symbols.find((s) => f.symbol !== "" && s.qualified === f.symbol);
    return symbol?.range ?? null;
  };
  const before =
    (await extent(then, languageOf(f.path))) ?? (then !== null && f.side === "RIGHT" ? around(then, f.line) : null);

  const uses = new Set(identifiers((then ?? "").split("\n").slice((before?.start ?? 1) - 1, before?.end ?? 0)));
  const touched = since.changed.filter(
    (c) =>
      (c.path === f.path && (c.symbol === f.symbol || f.symbol === "" || f.side === "LEFT")) ||
      uses.has(c.symbol.split(".").at(-1)!),
  );
  if (touched.length === 0 && !argument) return null;

  const out: Evidence[] = [];
  const add = async (revision: Revision, where: string, range: LineRange | null) => {
    if (!range) return;
    const e = await since.store.add({
      kind: revision === "base" ? "base" : "change",
      path: where,
      revision,
      startLine: range.start,
      endLine: Math.min(range.end, range.start + MAX_LINES),
      symbol: f.symbol,
    });
    if (e && !out.includes(e)) out.push(e);
  };
  if (touched.length > 0 || now === null) await add("base", f.path, before);
  const after = await extent(now, languageOf(path));
  await add("head", path, after);
  if (!after && now !== null)
    for (const hunk of file?.hunks.slice(0, 4) ?? []) await add("head", path, around(now, hunk.newStart));
  if (argument) {
    if (!after && now !== null && !file) await add("head", path, around(now, f.line));
    // "The caller checks that" is the most common objection, so the callers have to be there.
    const uses = own ? await repo.grep(headSha, [own], MAX_USES) : [];
    for (const hit of uses
      .filter(
        (u) =>
          !excluded(u.path) &&
          !out.some((e) => e.revision === "head" && e.path === u.path && u.line >= e.startLine && u.line <= e.endLine),
      )
      .slice(0, MAX_USES)) {
      const text = await repo.read(headSha, hit.path);
      if (text !== null) await add("head", hit.path, around(text, hit.line));
    }
  }
  // The symbol may have moved, and the fix may be in something it calls.
  const names = [
    ...(after || !own ? [] : [own]),
    ...touched.map((c) => c.symbol),
    ...(argument ? identifiers([argument.text]).slice(0, 8) : []),
  ].filter(Boolean);
  out.push(...(await since.retriever.lookup(names, new Set(out.map((e) => e.id)))));
  return out;
}

function around(text: string, line: number): LineRange {
  return { start: Math.max(1, line - WINDOW), end: Math.min(text.split("\n").length, line + WINDOW) };
}

async function ask(
  f: KnownFinding,
  evidence: Evidence[],
  since: Since,
  { gateway }: Context,
  argument: Argument | undefined,
  model: Config["models"]["judge"],
): Promise<Answered> {
  const reply = await gateway.call(
    {
      task: "revalidate",
      ...roleSettings(model),
      system: revalidatePrompt,
      cacheSystem: false,
      user: untrusted(
        `Reported defect (${f.category}) in ${f.path}, line ${f.line}${f.symbol ? `, ${f.symbol}` : ""}:\n${since.store.display(f.text)}\n\n${argument ? `Reply from a maintainer:\n${since.store.display(argument.text).replace(/<(\/?)evidence/gi, "<$1 evidence")}\n\n` : ""}${since.renderer.render(evidence)}`,
      ),
      schema: RevalidationSchema,
    },
    "judgement",
  );
  const shown = new Set(evidence.map((e) => e.id));
  const cited = reply.supporting_evidence_ids;
  const proven = cited.length > 0 && cited.every((id) => shown.has(id));
  const closes = reply.status === "fixed" || (reply.status === "withdrawn" && argument !== undefined);
  return { status: proven && closes ? (reply.status as "fixed" | "withdrawn") : "open", reason: reply.reason };
}
