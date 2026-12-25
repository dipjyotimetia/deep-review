import { languageOf } from "../analysis/languages.ts";
import type { GitRepo, GrepHit } from "../git/repo.ts";

const MAX_INDEX_BYTES = 32 * 1024 * 1024;
const MAX_FILE_BYTES = 256 * 1024;
/** A word on more lines than this says nothing about any of them. */
const MAX_HITS_PER_WORD = 300;
const MAX_HITS_PER_FILE = 20;
const NOT_CODE = new Set(["markdown", "text", "json", "yaml", "toml"]);

/**
 * Where each identifier occurs, built in memory from one read of the commit. Large changes ask for
 * thousands of names, and one git process per question took minutes.
 */
export class WordIndex {
  private constructor(
    private readonly paths: string[],
    /** Pairs of file number and line. */
    private readonly words: Map<string, number[]>,
  ) {}

  /** When the repository does not fit, the files closest to the change are indexed. */
  static async build(
    repo: GitRepo,
    sha: string,
    near: string[],
    excluded: (path: string) => boolean,
  ): Promise<WordIndex> {
    const changed = new Set(near);
    const folders = new Set(near.flatMap(ancestors));
    const closeness = (path: string): number =>
      changed.has(path)
        ? 1000
        : (ancestors(path)
            .find((a) => folders.has(a))
            ?.split("/").length ?? 0);
    const candidates = [...(await repo.tree(sha)).values()]
      .filter((e) => e.size <= MAX_FILE_BYTES && !NOT_CODE.has(languageOf(e.path)) && !excluded(e.path))
      .map((e) => ({ ...e, near: closeness(e.path) }))
      .sort((a, b) => b.near - a.near || a.path.localeCompare(b.path));
    const paths: string[] = [];
    let bytes = 0;
    for (const e of candidates) {
      if (bytes + e.size > MAX_INDEX_BYTES) break;
      bytes += e.size;
      paths.push(e.path);
    }
    await repo.preload(sha, paths);

    const words = new Map<string, number[]>();
    for (const [file, path] of paths.entries()) {
      const text = await repo.read(sha, path);
      if (text === null) continue;
      const perFile = new Map<string, number>();
      let line = 1;
      let from = 0;
      for (const m of text.matchAll(/[\p{L}_$][\p{L}\p{N}_$]*/gu)) {
        const word = m[0];
        if (word.length < 2) continue;
        for (let i = text.indexOf("\n", from); i >= 0 && i < m.index; i = text.indexOf("\n", from)) {
          line++;
          from = i + 1;
        }
        let hits = words.get(word);
        if (!hits) words.set(word, (hits = []));
        const seen = perFile.get(word) ?? 0;
        const repeated = hits.at(-1) === line && hits.at(-2) === file;
        if (repeated || seen >= MAX_HITS_PER_FILE || hits.length >= 2 * MAX_HITS_PER_WORD) continue;
        perFile.set(word, seen + 1);
        hits.push(file, line);
      }
    }
    return new WordIndex(paths, words);
  }

  find(names: string[]): GrepHit[] {
    const out: GrepHit[] = [];
    for (const name of new Set(names)) {
      const hits = this.words.get(name) ?? [];
      for (let i = 0; i < hits.length; i += 2) out.push({ path: this.paths[hits[i]!]!, line: hits[i + 1]! });
    }
    return out;
  }
}

/** "a/b/c.ts" gives ["a/b", "a", ""]. */
function ancestors(path: string): string[] {
  const parts = path.split("/").slice(0, -1);
  return Array.from({ length: parts.length + 1 }, (_, i) => parts.slice(0, parts.length - i).join("/"));
}
