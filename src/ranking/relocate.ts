import { parseDiff, type FileDiff } from "../diff/parser.ts";
import type { GitRepo } from "../git/repo.ts";
import type { KnownFinding } from "../github/metadata.ts";

/** Matches no line of any file. */
const GONE = -1000;

/** Where a line of the old version is in the new one, or GONE. */
export function newLineOf(line: number, file: FileDiff): number {
  let shift = 0;
  for (const hunk of file.hunks) {
    const own = hunk.lines.find((l) => l.oldLine === line);
    if (own) return own.newLine ?? GONE;
    if (hunk.oldStart > line) break;
    shift += hunk.lines.reduce((n, l) => n + (l.type === "add" ? 1 : l.type === "del" ? -1 : 0), 0);
  }
  return line + shift;
}

/**
 * Comments keep the line numbers of the commit they were written for. Compared with a newer commit, an old number
 * can point at unrelated code, and a new defect there would look as if it had been reported.
 */
export async function relocate(known: KnownFinding[], repo: GitRepo, headSha: string): Promise<KnownFinding[]> {
  const diffs = new Map<string, FileDiff[] | null>();
  const out: KnownFinding[] = [];
  for (const k of known) {
    // The left side is the version before the pull request, which a push does not change.
    if (k.side === "LEFT" || !k.head || k.head === headSha) {
      out.push(k);
      continue;
    }
    // A force push can make the old commit disappear.
    if (!diffs.has(k.head))
      diffs.set(k.head, (await repo.tryFetch(k.head)) ? parseDiff(await repo.diff(k.head, headSha)) : null);
    const files = diffs.get(k.head);
    const file = files?.find((f) => f.oldPath === k.path);
    if (!files) out.push({ ...k, line: GONE });
    else if (file) out.push({ ...k, path: file.newPath, line: newLineOf(k.line, file) });
    else out.push(k);
  }
  return out;
}
