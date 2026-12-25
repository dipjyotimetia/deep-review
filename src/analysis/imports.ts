import { posix } from "node:path";
import type { LineRange } from "../contracts.ts";

const MAX_SCANNED = 300;
const MAX_LINES = 80;
/** Only at the start of a line. An import inside a function belongs to that function. */
const IMPORT =
  /^(import\b|from\s+[\w.]+\s+import\b|(pub(\([^)]*\))?\s+)?use\s+[\w:{]|using\s+[\w.]+|#\s*include\b|require(_relative)?\b|(const|let|var)\s+.+=\s*require\(|export\s+.*\bfrom\s)/;

export interface Imports {
  range: LineRange;
  /** Names of modules as they are written, for example "./store" or "app.users". */
  sources: string[];
}

/** Where a file says which of several things with the same name it means. */
export function importsOf(source: string): Imports | null {
  const lines = source.split("\n").slice(0, MAX_SCANNED);
  let start = 0;
  let end = 0;
  const statements: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    if (!IMPORT.test(lines[i]!)) continue;
    if (start > 0 && i + 1 - start >= MAX_LINES) break;
    start ||= i + 1;
    let statement = lines[i]!;
    // import { a, b } from, import ( ... ) and from x import ( ... ) can go over several lines.
    const open = /[({][^)}]*$/.test(statement);
    while (open && i + 1 < lines.length && !/[)}]/.test(lines[i]!)) statement += `\n${lines[++i]!}`;
    end = Math.min(i + 1, start + MAX_LINES - 1);
    statements.push(statement);
  }
  if (start === 0) return null;
  const sources = statements.flatMap((s) => {
    const quoted = [...s.matchAll(/["'`<]([^"'`<>\s]+)["'`>]/g)].map((m) => m[1]!);
    return quoted.length > 0
      ? quoted
      : [...s.matchAll(/[\w]+(?:(?:\.|::)\w+)*/g)]
          .map((m) => m[0])
          .filter((w) => !/^(import|from|use|using|pub|static|as)$/.test(w));
  });
  return { range: { start, end }, sources: [...new Set(sources)] };
}

/** Whether `path` can be what `from` refers to with one of these imports. Names of modules only give a hint. */
export function isImported(path: string, from: string, sources: string[]): boolean {
  const stem = path.replace(/\.\w+$/, "").replace(/\/(index|mod|__init__)$/, "");
  const folder = posix.dirname(path);
  return sources.some((source) => {
    if (source.startsWith(".") && source.includes("/"))
      return posix.join(posix.dirname(from), source.replace(/\.[cm]?[jt]sx?$/, "")) === stem;
    const last = source
      .replace(/\.\w{1,3}$/, "")
      .split(/[./]|::/)
      .filter(Boolean)
      .at(-1);
    return last !== undefined && [stem, folder].some((p) => p === last || p.endsWith(`/${last}`));
  });
}
