import type { ChangeUnit, LineRange } from "../contracts.ts";
import type { DiffLine, FileDiff } from "../diff/parser.ts";
import type { GitRepo } from "../git/repo.ts";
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

/** Groups changed lines by the definition they belong to, instead of cutting the diff at arbitrary points. */
export async function buildUnits(file: FileDiff, repo: GitRepo, mergeBase: string, head: string): Promise<Omit<ChangeUnit, "id">[]> {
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
      const symbol = line.type === "add" ? enclosing(headSymbols, line.newLine!) : enclosing(baseSymbols, line.oldLine!);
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
  for (const bucket of buckets.values()) {
    const addedLines = bucket.added.map((l) => l.text);
    const removedLines = bucket.removed.map((l) => l.text);
    if ([...addedLines, ...removedLines].every((l) => l.trim() === "")) continue;
    const named = bucket.head ?? bucket.base;
    const twin = (symbols: SymbolDef[]) => (named ? (symbols.find((s) => s.qualified === named.qualified) ?? null) : null);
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
