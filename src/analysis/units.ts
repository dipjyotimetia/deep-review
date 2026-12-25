import type { ChangeUnit, LineRange } from "../contracts.ts";
import type { DiffLine, FileDiff } from "../diff/parser.ts";
import type { GitRepo } from "../git/repo.ts";
import { sha256 } from "../security/hash.ts";
import { identifiers } from "./identifiers.ts";
import { isTestPath, languageOf } from "./languages.ts";
import { assessRisk } from "./risk.ts";
import { enclosing, extractSymbols, type SymbolDef } from "./symbols.ts";

interface Bucket {
  head: SymbolDef | null;
  base: SymbolDef | null;
  added: DiffLine[];
  removed: DiffLine[];
}

function toRanges(lines: number[]): LineRange[] {
  const out: LineRange[] = [];
  for (const n of [...lines].sort((a, b) => a - b)) {
    const last = out.at(-1);
    if (last && n <= last.end + 1) last.end = n;
    else out.push({ start: n, end: n });
  }
  return out;
}

/** With a window of context on both sides, this stays below what one evidence item can show. */
const MAX_UNIT_LINES = 300;

function chunks(lines: DiffLine[], position: (l: DiffLine) => number): DiffLine[][] {
  const out: DiffLine[][] = [];
  for (const line of lines) {
    const last = out.at(-1);
    if (last && position(line) - position(last[0]!) < MAX_UNIT_LINES) last.push(line);
    else out.push([line]);
  }
  return out;
}

/** A long change becomes several units. Otherwise its end would be cut off and nobody would read it. */
function divide(bucket: Bucket): Bucket[] {
  const added = chunks(bucket.added, (l) => l.newLine!);
  const removed = chunks(bucket.removed, (l) => l.oldLine!);
  return Array.from({ length: Math.max(added.length, removed.length) }, (_, i) => ({
    ...bucket,
    added: added[i] ?? [],
    removed: removed[i] ?? [],
  }));
}

/** Groups changed lines by the definition they belong to, instead of cutting the diff at arbitrary points. */
export async function buildUnits(
  file: FileDiff,
  repo: GitRepo,
  mergeBase: string,
  head: string,
): Promise<Omit<ChangeUnit, "id">[]> {
  const language = languageOf(file.newPath);
  const [headText, baseText] = await Promise.all([
    file.status === "deleted" ? null : repo.read(head, file.newPath),
    file.status === "added" ? null : repo.read(mergeBase, file.oldPath),
  ]);
  const headSymbols = headText ? await extractSymbols(headText, language) : [];
  const baseSymbols = baseText ? await extractSymbols(baseText, language) : [];

  const buckets = new Map<string, Bucket>();
  file.hunks.forEach((hunk, hunkIndex) => {
    for (const line of hunk.lines) {
      if (line.type === "context") continue;
      const symbol =
        line.type === "add" ? enclosing(headSymbols, line.newLine!) : enclosing(baseSymbols, line.oldLine!);
      // File-level changes far apart are unrelated, so each hunk is its own unit.
      const key = symbol ? `s:${symbol.qualified}` : `h:${hunkIndex}`;
      let bucket = buckets.get(key);
      if (!bucket) buckets.set(key, (bucket = { head: null, base: null, added: [], removed: [] }));
      if (line.type === "add") {
        bucket.added.push(line);
        bucket.head = symbol;
      } else {
        bucket.removed.push(line);
        bucket.base = symbol;
      }
    }
  });

  const units: Omit<ChangeUnit, "id">[] = [];
  const twins = new Map<string, number>();
  const keyOf = (symbol: string, added: string[], removed: string[]): string => {
    const content = sha256(JSON.stringify([file.newPath, symbol, added, removed]));
    const n = twins.get(content) ?? 0;
    twins.set(content, n + 1);
    // The same edit twice in one file is two units.
    return (n === 0 ? content : sha256(`${content} ${n}`)).slice(0, 12);
  };
  for (const bucket of [...buckets.values()].flatMap(divide)) {
    const addedLines = bucket.added.map((l) => l.text);
    const removedLines = bucket.removed.map((l) => l.text);
    if ([...addedLines, ...removedLines].every((l) => l.trim() === "")) continue;
    const named = bucket.head ?? bucket.base;
    const twin = (symbols: SymbolDef[]) =>
      named ? (symbols.find((s) => s.qualified === named.qualified) ?? null) : null;
    const headSymbol = bucket.head ?? twin(headSymbols);
    const baseSymbol = bucket.base ?? twin(baseSymbols);
    const risk = assessRisk({
      path: file.newPath,
      language,
      addedLines,
      removedLines,
      isTest: isTestPath(file.newPath),
    });
    units.push({
      key: keyOf(named?.qualified ?? "", addedLines, removedLines),
      path: file.newPath,
      oldPath: file.oldPath,
      language,
      symbol: named?.qualified ?? "",
      symbolKind: named?.kind ?? "file",
      changeType: named && !headSymbol ? "deleted" : named && !baseSymbol ? "added" : file.status,
      oldRanges: toRanges(bucket.removed.map((l) => l.oldLine!)),
      newRanges: toRanges(bucket.added.map((l) => l.newLine!)),
      headExtent: headSymbol?.range ?? null,
      baseExtent: baseSymbol?.range ?? null,
      addedLines,
      removedLines,
      dependencies: identifiers([...addedLines, ...removedLines]),
      riskFactors: risk.factors,
      riskScore: risk.score,
      categories: risk.categories,
    });
  }
  return units;
}
