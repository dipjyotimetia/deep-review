import { identifiers } from "../analysis/identifiers.ts";
import { isTestPath, languageOf } from "../analysis/languages.ts";
import { importsOf, isImported } from "../analysis/imports.ts";
import { enclosing, extractSymbols, type SymbolDef } from "../analysis/symbols.ts";
import type { Config } from "../config/schema.ts";
import type { ChangeUnit, Evidence, EvidenceKind, LineRange, Lookup, Revision } from "../contracts.ts";
import { evidenceTokens, type EvidenceRequest, type EvidenceStore } from "../evidence/store.ts";
import type { GitRepo, GrepHit } from "../git/repo.ts";
import { bm25 } from "./bm25.ts";
import { WordIndex } from "./word-index.ts";

/** Starting weights from the design. Tune them with retrieval evaluation, not by intuition. */
export const WEIGHTS = { symbol: 0.35, dependency: 0.25, lexical: 0.2, test: 0.15, proximity: 0.05 };

const MAX_CHUNK_LINES = 90;
const MAX_CHANGE_LINES = 400;
const WINDOW = 25;
const MAX_FILES_PARSED = 25;
const MAX_IDENTIFIERS = 24;
const MIN_RELEVANCE = 0.2;
/** For one thing that a judge asked for. */
const MAX_ANSWERS = 4;
/** More definitions of one name than this say nothing about which one is meant. */
const MAX_SAME_NAME = 3;
const MAX_ASKED_LINES = 120;
const MAX_LOOKUPS = 6;

interface Chunk {
  kind: EvidenceKind;
  path: string;
  range: LineRange;
  symbol: string;
  symbolScore: number;
  dependencyScore: number;
  isTest: boolean;
  names: string[];
}

export interface EvidenceBundle {
  unitId: string;
  /** The changed code itself, in both revisions. */
  change: Evidence[];
  context: Evidence[];
  /** Part of the change was too long to show. The review must report partial coverage. */
  truncated: boolean;
}

export class Retriever {
  private index: Promise<WordIndex> | null = null;
  private readonly symbols = new Map<string, Promise<SymbolDef[]>>();

  constructor(
    private readonly repo: GitRepo,
    private readonly store: EvidenceStore,
    private readonly config: Config["context"],
    /** Files that searches should prefer when the repository is too big to index, and files to leave out. */
    private readonly scope: { near: string[]; excluded: (path: string) => boolean } = {
      near: [],
      excluded: () => false,
    },
  ) {}

  /** The smallest set of code that could establish or disprove a defect in this unit. */
  async retrieve(unit: ChangeUnit, withContext = true): Promise<EvidenceBundle> {
    const { change, truncated } = await this.changedCode(unit);
    if (!withContext) return { unitId: unit.id, change, context: [], truncated };
    let budget = this.config["max-tokens-per-unit"] - change.reduce((n, e) => n + evidenceTokens(e), 0);
    const context: Evidence[] = [];
    const imports = await this.imports(unit, change);
    if (imports) {
      context.push(imports);
      budget -= evidenceTokens(imports);
    }
    if (budget > 0) {
      for (const chunk of await this.rankedChunks(unit)) {
        const evidence = await this.store.add({
          kind: chunk.kind,
          path: chunk.path,
          revision: "head",
          startLine: chunk.range.start,
          endLine: chunk.range.end,
          symbol: chunk.symbol,
        });
        if (!evidence || change.includes(evidence) || context.includes(evidence)) continue;
        const cost = evidenceTokens(evidence);
        if (cost > budget) continue;
        budget -= cost;
        context.push(evidence);
      }
    }
    return { unitId: unit.id, change, context, truncated };
  }

  /** Targeted search for definitions that could confirm or contradict one finding. */
  async lookup(names: string[], exclude: ReadonlySet<string>, maxTokens = 4000): Promise<Evidence[]> {
    const wanted = [...new Set(names.flatMap((n) => n.split(/[^\p{L}\p{N}_$]+/u)).filter((n) => n.length > 1))].slice(
      0,
      12,
    );
    const out: Evidence[] = [];
    let budget = maxTokens;
    for (const chunk of await this.definitions(wanted, 1)) {
      const evidence = await this.store.add({
        kind: "definition",
        path: chunk.path,
        revision: "head",
        startLine: chunk.range.start,
        endLine: chunk.range.end,
        symbol: chunk.symbol,
      });
      if (!evidence || exclude.has(evidence.id) || out.includes(evidence)) continue;
      const cost = evidenceTokens(evidence);
      if (cost > budget) continue;
      budget -= cost;
      out.push(evidence);
    }
    return out;
  }

  /**
   * Reads what a judge asked for. Everything comes from the two commits of this review, and what is not there is
   * returned, so that the judge can be told.
   */
  async answer(
    lookups: Lookup[],
    exclude: ReadonlySet<string>,
    maxTokens = 4000,
  ): Promise<{ found: Evidence[]; missing: Lookup[] }> {
    const found: Evidence[] = [];
    const missing: Lookup[] = [];
    let budget = maxTokens;
    for (const lookup of lookups.slice(0, MAX_LOOKUPS)) {
      let any = false;
      for (const place of (await this.places(lookup))
        .filter((p) => !this.scope.excluded(p.path))
        .slice(0, MAX_ANSWERS)) {
        const evidence = await this.store.add(place);
        if (!evidence) continue;
        any = true;
        if (exclude.has(evidence.id) || found.includes(evidence)) continue;
        const cost = evidenceTokens(evidence);
        if (cost > budget) continue;
        budget -= cost;
        found.push(evidence);
      }
      if (!any) missing.push(lookup);
    }
    return { found, missing };
  }

  private async places({ kind, target }: Lookup): Promise<EvidenceRequest[]> {
    const lines = /^(.+?):(\d+)(?:-(\d+))?$/.exec(target.trim());
    const revision: Revision = kind === "base" ? "base" : "head";
    if (lines && kind !== "text") {
      const start = Number(lines[2]);
      const end = Math.min(Number(lines[3] ?? start), start + MAX_ASKED_LINES - 1);
      return end < start
        ? []
        : [
            {
              kind: kind === "base" ? "base" : "text",
              path: lines[1]!,
              revision,
              startLine: start,
              endLine: end,
              symbol: "",
            },
          ];
    }
    if (kind === "text") return this.around(await this.repo.grepText(this.store.shas.head, target.trim()), "text", "");
    const name = target
      .split(/[^\p{L}\p{N}_$]+/u)
      .filter(Boolean)
      .at(-1);
    if (!name) return [];
    if (kind === "callers") {
      const definitions = await this.definitions([name], 1);
      const uses = (await this.search([name])).filter(
        (h) => !definitions.some((d) => d.path === h.path && d.range.start === h.line),
      );
      return this.around(uses, "caller", name);
    }
    if (kind === "definition" || kind === "lines") {
      return (await this.definitions([name], 1)).map((c) => ({
        kind: "definition",
        path: c.path,
        revision,
        startLine: c.range.start,
        endLine: c.range.end,
        symbol: c.symbol,
      }));
    }
    const out: EvidenceRequest[] = [];
    const hits = await this.repo.grep(this.store.shas.base, [name], 5);
    for (const path of this.filesOf(hits)
      .filter((p) => !this.scope.excluded(p))
      .slice(0, 8)) {
      const symbols = await extractSymbols((await this.repo.read(this.store.shas.base, path)) ?? "", languageOf(path));
      for (const s of symbols.filter((s) => s.name === name)) {
        out.push({
          kind: "base",
          path,
          revision,
          startLine: s.range.start,
          endLine: Math.min(s.range.end, s.range.start + MAX_CHUNK_LINES - 1),
          symbol: s.qualified,
        });
      }
    }
    return out;
  }

  /** The definition around each hit, or some lines when there is none. Every file gets its turn before any gets a second. */
  private async around(hits: GrepHit[], kind: "caller" | "text", name: string): Promise<EvidenceRequest[]> {
    const turn = new Map<string, number>();
    const ordered = hits
      .filter((h) => !this.scope.excluded(h.path))
      .map((h) => {
        const n = turn.get(h.path) ?? 0;
        turn.set(h.path, n + 1);
        return { ...h, n };
      })
      .sort((a, b) => a.n - b.n)
      .slice(0, 2 * MAX_ANSWERS);
    const out = new Map<string, EvidenceRequest>();
    for (const hit of ordered) {
      const symbol = enclosing(await this.symbolsOf(hit.path), hit.line);
      // Only an import line, which shows nothing about how it is used.
      if (
        kind === "caller" &&
        !symbol &&
        /^\s*(import|from|use|using)\b/.test(
          (await this.repo.read(this.store.shas.head, hit.path))?.split("\n")[hit.line - 1] ?? "",
        )
      )
        continue;
      const range = around(hit.line, symbol?.range ?? null);
      out.set(`${hit.path}:${range.start}`, {
        kind,
        path: hit.path,
        revision: "head",
        startLine: range.start,
        endLine: range.end,
        symbol: symbol?.qualified ?? name,
      });
    }
    return [...out.values()];
  }

  /** The imports of the changed file. They say which of several definitions with the same name is meant. */
  private async imports(unit: ChangeUnit, change: Evidence[]): Promise<Evidence | null> {
    const text = await this.repo.read(this.store.shas.head, unit.path);
    const range = text === null ? null : importsOf(text)?.range;
    if (!range || change.some((e) => e.revision === "head" && e.startLine <= range.start && e.endLine >= range.end))
      return null;
    return this.store.add({
      kind: "imports",
      path: unit.path,
      revision: "head",
      startLine: range.start,
      endLine: range.end,
      symbol: "",
    });
  }

  /** Whether a name occurs anywhere in either revision. */
  async exists(name: string): Promise<boolean> {
    const last = name
      .split(/[^\p{L}\p{N}_$]+/u)
      .filter(Boolean)
      .at(-1);
    if (!last) return false;
    if ((await this.search([last])).length > 0) return true;
    // The index can leave files out. Only a search of everything can say that a name does not exist.
    for (const sha of [this.store.shas.head, this.store.shas.base]) {
      if ((await this.repo.grep(sha, [last], 1)).length > 0) return true;
    }
    return false;
  }

  private async changedCode(unit: ChangeUnit): Promise<{ change: Evidence[]; truncated: boolean }> {
    const out: Evidence[] = [];
    let truncated = false;
    const addAll = async (revision: Revision, path: string, extent: LineRange | null, ranges: LineRange[]) => {
      for (const r of slices(extent, ranges)) {
        const limit = r.start + MAX_CHANGE_LINES - 1;
        // The window can reach past the last change. Only cutting off changed lines counts as truncation.
        if (ranges.some((c) => c.end > limit && c.start <= r.end && c.end >= r.start)) truncated = true;
        const e = await this.store.add({
          kind: revision === "head" ? "change" : "base",
          path,
          revision,
          startLine: r.start,
          endLine: Math.min(r.end, limit),
          symbol: unit.symbol,
        });
        if (e && !out.includes(e)) out.push(e);
      }
    };
    await addAll("head", unit.path, unit.headExtent, unit.newRanges);
    if (this.config["include-base-revision"] || unit.newRanges.length === 0) {
      await addAll("base", unit.oldPath, unit.baseExtent, unit.oldRanges);
    }
    return { change: out, truncated };
  }

  private async rankedChunks(unit: ChangeUnit): Promise<Chunk[]> {
    const own = unit.symbol.split(".").at(-1) ?? "";
    const chunks: Chunk[] = [];

    let frontier = unit.dependencies.filter((d) => d !== own).slice(0, MAX_IDENTIFIERS);
    const seen = new Set(frontier);
    for (let hop = 1; hop <= this.config["max-dependency-depth"] && frontier.length > 0; hop++) {
      const found = await this.definitions(frontier, 1 / hop);
      if (hop === 1) await this.preferImported(found, unit.path);
      chunks.push(...found);
      const next: string[] = [];
      for (const chunk of found.slice(0, 8)) {
        for (const name of chunk.names) {
          if (!seen.has(name) && next.length < MAX_IDENTIFIERS) {
            seen.add(name);
            next.push(name);
          }
        }
      }
      frontier = next;
    }
    if (own) chunks.push(...(await this.references(own, unit)));

    const unique = new Map<string, Chunk>();
    for (const c of chunks) {
      if (
        c.path === unit.path &&
        unit.headExtent &&
        c.range.start >= unit.headExtent.start &&
        c.range.end <= unit.headExtent.end
      ) {
        continue;
      }
      const key = `${c.path}:${c.range.start}`;
      const previous = unique.get(key);
      if (!previous || c.symbolScore + c.dependencyScore > previous.symbolScore + previous.dependencyScore)
        unique.set(key, c);
    }
    const list = [...unique.values()];
    const texts = await Promise.all(list.map((c) => this.text(c)));
    const sameName = new Map<string, number>();
    const lexical = bm25([...unit.addedLines, ...unit.removedLines].join("\n"), texts);
    return list
      .map((chunk, i) => ({
        chunk,
        score:
          WEIGHTS.symbol * chunk.symbolScore +
          WEIGHTS.dependency * chunk.dependencyScore +
          WEIGHTS.lexical * lexical[i]! +
          WEIGHTS.test * (chunk.isTest ? 1 : 0) +
          WEIGHTS.proximity * proximity(unit.path, chunk.path),
      }))
      .filter((x) => x.score >= MIN_RELEVANCE)
      .sort(
        (a, b) =>
          b.score - a.score || a.chunk.path.localeCompare(b.chunk.path) || a.chunk.range.start - b.chunk.range.start,
      )
      .map((x) => x.chunk)
      .filter((c) => {
        if (c.kind !== "definition") return true;
        const name = c.symbol.split(".").at(-1)!;
        sameName.set(name, (sameName.get(name) ?? 0) + 1);
        return sameName.get(name)! <= MAX_SAME_NAME;
      });
  }

  /** Several things can have the same name. Those that the changed file cannot mean go to the back. */
  private async preferImported(chunks: Chunk[], from: string): Promise<void> {
    const sources = importsOf((await this.repo.read(this.store.shas.head, from)) ?? "")?.sources ?? [];
    const near = (c: Chunk) => c.path === from || isImported(c.path, from, sources);
    // In Go and Java, files of one folder see each other without an import.
    const folder = (c: Chunk) => c.path.split("/").slice(0, -1).join("/") === from.split("/").slice(0, -1).join("/");
    for (const same of Map.groupBy(chunks, (c) => c.symbol.split(".").at(-1)!).values()) {
      const meant = same.some(near) ? near : folder;
      if (!same.some(meant)) continue;
      for (const c of same.filter((c) => !meant(c))) {
        c.symbolScore *= 0.5;
        c.dependencyScore *= 0.2;
      }
    }
  }

  private async search(names: string[]): Promise<GrepHit[]> {
    this.index ??= WordIndex.build(this.repo, this.store.shas.head, this.scope.near, this.scope.excluded);
    return (await this.index).find(names);
  }

  private async definitions(names: string[], weight: number): Promise<Chunk[]> {
    const hits = await this.search(names);
    const wanted = new Set(names);
    const out: Chunk[] = [];
    for (const path of this.filesOf(hits)) {
      for (const def of await this.symbolsOf(path)) {
        if (!wanted.has(def.name)) continue;
        const range = { start: def.range.start, end: Math.min(def.range.end, def.range.start + MAX_CHUNK_LINES - 1) };
        const text = (await this.repo.read(this.store.shas.head, path))!.split("\n").slice(range.start - 1, range.end);
        out.push({
          kind: "definition",
          path,
          range,
          symbol: def.qualified,
          symbolScore: weight,
          dependencyScore: weight,
          isTest: isTestPath(path),
          names: identifiers(text).slice(0, MAX_IDENTIFIERS),
        });
      }
    }
    return out;
  }

  private async references(name: string, unit: ChangeUnit): Promise<Chunk[]> {
    const wantTests = this.config["include-tests"];
    const wantCallers = this.config["include-callers"];
    if (!wantTests && !wantCallers) return [];
    const hits = await this.search([name]);
    const out: Chunk[] = [];
    for (const path of this.filesOf(hits)) {
      const isTest = isTestPath(path);
      if (isTest ? !wantTests : !wantCallers) continue;
      const symbols = await this.symbolsOf(path);
      for (const hit of hits.filter((h) => h.path === path).slice(0, 4)) {
        const caller = enclosing(symbols, hit.line);
        if (path === unit.path && caller?.qualified === unit.symbol) continue;
        out.push({
          kind: isTest ? "test" : "caller",
          path,
          range: around(hit.line, caller?.range ?? null),
          symbol: caller?.qualified ?? "",
          symbolScore: 0.8,
          dependencyScore: 0.8,
          isTest,
          names: [],
        });
      }
    }
    return out;
  }

  /** Files with the most distinct hits first, so that the parse limit drops the least useful ones. */
  private filesOf(hits: GrepHit[]): string[] {
    const counts = new Map<string, number>();
    for (const h of hits) counts.set(h.path, (counts.get(h.path) ?? 0) + 1);
    return [...counts]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, MAX_FILES_PARSED)
      .map(([path]) => path);
  }

  private symbolsOf(path: string): Promise<SymbolDef[]> {
    let pending = this.symbols.get(path);
    if (!pending) {
      pending = this.repo
        .read(this.store.shas.head, path)
        .then((text) => (text === null ? [] : extractSymbols(text, languageOf(path))));
      this.symbols.set(path, pending);
    }
    return pending;
  }

  private async text(c: Chunk): Promise<string> {
    const text = await this.repo.read(this.store.shas.head, c.path);
    return (text ?? "")
      .split("\n")
      .slice(c.range.start - 1, c.range.end)
      .join("\n");
  }
}

/** The whole definition when it is short, otherwise windows around what changed. */
function slices(extent: LineRange | null, ranges: LineRange[]): LineRange[] {
  if (extent && extent.end - extent.start < 2 * MAX_CHUNK_LINES) return [extent];
  const out: LineRange[] = [];
  for (const r of ranges) {
    const start = Math.max(extent?.start ?? 1, r.start - WINDOW);
    const end = Math.min(extent?.end ?? Number.MAX_SAFE_INTEGER, r.end + WINDOW);
    const last = out.at(-1);
    if (last && start <= last.end + 1) last.end = Math.max(last.end, end);
    else out.push({ start, end });
  }
  return out;
}

function around(line: number, extent: LineRange | null): LineRange {
  if (extent && extent.end - extent.start < MAX_CHUNK_LINES) return extent;
  return {
    start: Math.max(extent?.start ?? 1, line - WINDOW),
    end: Math.min(extent?.end ?? Number.MAX_SAFE_INTEGER, line + WINDOW),
  };
}

function proximity(a: string, b: string): number {
  const x = a.split("/").slice(0, -1);
  const y = b.split("/").slice(0, -1);
  let shared = 0;
  while (shared < x.length && shared < y.length && x[shared] === y[shared]) shared++;
  const longest = Math.max(x.length, y.length);
  return longest === 0 ? 1 : shared / longest;
}
