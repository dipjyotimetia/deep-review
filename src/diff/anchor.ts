import type { Anchor, ChangeUnit, Evidence, LineRange, Side } from "../contracts.ts";
import type { DiffLine, FileDiff } from "./parser.ts";

const normalize = (s: string): string => s.replace(/\s+/g, " ").trim();
const within = (n: number, r: LineRange): boolean => n >= r.start && n <= r.end;

export type AnchorResult = { ok: true; anchor: Anchor; remapped: boolean } | { ok: false; reason: string };

/**
 * Turns a quoted source line into a GitHub comment position.
 *
 * The model supplies text, never a line number. The text has to be in the evidence it
 * cites, and the position comes from our own diff.
 */
export function resolveAnchor(
  quote: string,
  evidence: Evidence,
  unit: ChangeUnit,
  file: FileDiff,
  display: (s: string) => string,
): AnchorResult {
  // Models sometimes copy the "  12 + | " gutter that evidence is shown with.
  const wanted = normalize((quote.split("\n").find((l) => l.trim()) ?? "").replace(/^\s*\d+ [ +-] \| ?/, ""));
  if (wanted.length < 2) return { ok: false, reason: "anchor quote is empty" };

  const side: Side = evidence.revision === "head" ? "RIGHT" : "LEFT";
  const samePath = evidence.path === (side === "RIGHT" ? file.newPath : file.oldPath);
  if (!samePath) return { ok: false, reason: "anchor evidence is not in the changed file" };

  const matches = evidence.content
    .split("\n")
    .map((text, i) => ({ text, line: evidence.startLine + i }))
    .filter(({ text }) => normalize(text) === wanted || normalize(display(text)) === wanted);
  if (matches.length === 0) return { ok: false, reason: "anchor quote does not appear in the cited evidence" };

  const changed = changedLines(file, side);
  const exact = matches.find((m) => changed.has(m.line));
  if (exact)
    return { ok: true, remapped: false, anchor: { path: file.newPath, line: exact.line, side, text: exact.text } };

  // The quoted line is real but unchanged. Move once to the closest changed line of the same definition.
  const from = matches[0]!.line;
  const ranges = side === "RIGHT" ? unit.newRanges : unit.oldRanges;
  const extent = (side === "RIGHT" ? unit.headExtent : unit.baseExtent) ?? {
    start: evidence.startLine,
    end: evidence.endLine,
  };
  if (!within(from, extent)) return { ok: false, reason: "anchor line is not part of this change" };
  const nearest = [...changed.values()]
    .filter((l) => ranges.some((r) => within(lineOn(l, side), r)) && l.text.trim() !== "")
    .sort((a, b) => Math.abs(lineOn(a, side) - from) - Math.abs(lineOn(b, side) - from))[0];
  if (!nearest) return { ok: false, reason: "no changed line to attach the comment to" };
  return {
    ok: true,
    remapped: true,
    anchor: { path: file.newPath, line: lineOn(nearest, side), side, text: nearest.text },
  };
}

const lineOn = (l: DiffLine, side: Side): number => (side === "RIGHT" ? l.newLine : l.oldLine)!;

export function changedLines(file: FileDiff, side: Side): Map<number, DiffLine> {
  const type = side === "RIGHT" ? "add" : "del";
  const out = new Map<number, DiffLine>();
  for (const hunk of file.hunks) for (const l of hunk.lines) if (l.type === type) out.set(lineOn(l, side), l);
  return out;
}

/** Last check before publishing: GitHub rejects the whole review if one position is outside the diff. */
export function anchorIsValid(anchor: Anchor, file: FileDiff | undefined): boolean {
  return file !== undefined && file.newPath === anchor.path && changedLines(file, anchor.side).has(anchor.line);
}
