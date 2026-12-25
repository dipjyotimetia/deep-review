import revalidatePrompt from "../../prompts/revalidate.md" with { type: "text" };
import { identifiers } from "../analysis/identifiers.ts";
import { languageOf } from "../analysis/languages.ts";
import { extractSymbols } from "../analysis/symbols.ts";
import { buildUnits } from "../analysis/units.ts";
import type { Config } from "../config/schema.ts";
import { RevalidationSchema, type Evidence, type LineRange, type Revision } from "../contracts.ts";
import { parseDiff, type FileDiff } from "../diff/parser.ts";
import { EvidenceStore } from "../evidence/store.ts";
import type { GitRepo } from "../git/repo.ts";
import type { KnownFinding } from "../github/metadata.ts";
import type { ModelGateway } from "../models/gateway.ts";
import { roleSettings } from "../models/provider.ts";
import { Retriever } from "../retrieval/retriever.ts";
import { EvidenceRenderer, untrusted } from "../reviewers/prompt.ts";

const MAX_CHECKED = 10;
const MAX_LINES = 200;
const WINDOW = 25;

export interface FixedFinding {
  finding: KnownFinding;
  reason: string;
}

interface Context {
  repo: GitRepo;
  headSha: string;
  gateway: ModelGateway;
  config: Config;
  excluded: (path: string) => boolean;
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
 * Looks at open findings again after a push. Without a change to the code in question there is nothing to ask.
 * Only a cited "fixed" counts. Any doubt or failure leaves the comment open. Results go into `fixed` one by
 * one, so that they survive when the budget runs out halfway.
 */
export async function findFixed(open: KnownFinding[], ctx: Context, fixed: FixedFinding[]): Promise<void> {
  const history = new Map<string, Since | null>();
  let asked = 0;
  for (const finding of open) {
    if (!finding.head || finding.head === ctx.headSha) continue;
    if (!history.has(finding.head)) history.set(finding.head, await whatChanged(finding.head, ctx));
    const since = history.get(finding.head);
    if (!since) continue;
    const file = since.files.find((f) => f.oldPath === finding.path);
    // On the left side the path is from before the pull request, and the code it names is already gone.
    if (file?.status === "deleted" && finding.side === "RIGHT") {
      fixed.push({ finding, reason: "The file was removed." });
      continue;
    }
    const evidence = await relevantCode(finding, file, since, ctx);
    if (!evidence || asked >= MAX_CHECKED) continue;
    asked++;
    const reason = await ask(finding, evidence, since, ctx);
    if (reason) fixed.push({ finding, reason });
  }
}

async function whatChanged(then: string, { repo, headSha, config, excluded }: Context): Promise<Since | null> {
  // A force push can make the old commit disappear.
  if (!(await repo.tryFetch(then))) return null;
  const files = parseDiff(await repo.diff(then, headSha)).filter((f) => !f.binary);
  const changed: Since["changed"] = [];
  for (const file of files.filter((f) => !excluded(f.newPath))) {
    for (const unit of await buildUnits(file, repo, then, headSha)) changed.push({ path: file.oldPath, symbol: unit.symbol });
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

/** Null when nothing that the finding depends on has changed. */
async function relevantCode(f: KnownFinding, file: FileDiff | undefined, since: Since, { repo, headSha }: Context): Promise<Evidence[] | null> {
  const path = file?.newPath ?? f.path;
  const [then, now] = await Promise.all([repo.read(since.store.shas.base, f.path), repo.read(headSha, path)]);
  const own = f.symbol.split(".").at(-1)!;
  const extent = async (text: string | null, language: string): Promise<LineRange | null> => {
    if (text === null) return null;
    const symbols = await extractSymbols(text, language);
    const symbol = symbols.find((s) => f.symbol !== "" && s.qualified === f.symbol);
    return symbol?.range ?? null;
  };
  const before = (await extent(then, languageOf(f.path))) ?? (then !== null && f.side === "RIGHT" ? around(then, f.line) : null);

  const uses = new Set(identifiers((then ?? "").split("\n").slice((before?.start ?? 1) - 1, before?.end ?? 0)));
  const touched = since.changed.filter((c) => (c.path === f.path && (c.symbol === f.symbol || f.symbol === "" || f.side === "LEFT")) || uses.has(c.symbol.split(".").at(-1)!));
  if (touched.length === 0) return null;

  const out: Evidence[] = [];
  const add = async (revision: Revision, where: string, range: LineRange | null) => {
    if (!range) return;
    const e = await since.store.add({ kind: revision === "base" ? "base" : "change", path: where, revision, startLine: range.start, endLine: Math.min(range.end, range.start + MAX_LINES), symbol: f.symbol });
    if (e && !out.includes(e)) out.push(e);
  };
  await add("base", f.path, before);
  const after = await extent(now, languageOf(path));
  await add("head", path, after);
  if (!after && now !== null) for (const hunk of file?.hunks.slice(0, 4) ?? []) await add("head", path, around(now, hunk.newStart));
  // The symbol may have moved, and the fix may be in something it calls.
  const names = [...(after || !own ? [] : [own]), ...touched.map((c) => c.symbol)].filter(Boolean);
  out.push(...(await since.retriever.lookup(names, new Set(out.map((e) => e.id)))));
  return out;
}

function around(text: string, line: number): LineRange {
  return { start: Math.max(1, line - WINDOW), end: Math.min(text.split("\n").length, line + WINDOW) };
}

async function ask(f: KnownFinding, evidence: Evidence[], since: Since, { gateway, config }: Context): Promise<string | null> {
  const reply = await gateway.call(
    {
      task: "revalidate",
      ...roleSettings(config.models.judge),
      system: revalidatePrompt,
      cacheSystem: false,
      user: untrusted(`Reported defect (${f.category}) in ${f.path}, line ${f.line}${f.symbol ? `, ${f.symbol}` : ""}:\n${since.store.display(f.text)}\n\n${since.renderer.render(evidence)}`),
      schema: RevalidationSchema,
    },
    "judgement",
  );
  const shown = new Set(evidence.map((e) => e.id));
  const cited = reply.supporting_evidence_ids;
  return reply.status === "fixed" && cited.length > 0 && cited.every((id) => shown.has(id)) ? reply.reason : null;
}
