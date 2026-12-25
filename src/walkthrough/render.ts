import type { ReviewSnapshot } from "../contracts.ts";
import { safeCode, safeInline, safeLabel, safeMarkdown } from "../security/text.ts";
import type { Place, Walkthrough } from "./write.ts";

/** Publishing under the same name replaces the last version. GitHub allows letters, digits, spaces and ".-_" here. */
export const ARTIFACT_NAME = "Deep Review Walkthrough";

/** Parentheses end a Markdown link, and encodeURIComponent leaves them alone. */
const encoded = (path: string): string =>
  path
    .split("/")
    .map((p) => encodeURIComponent(p).replace(/[()'*!]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`))
    .join("/");
const cell = (text: string): string => safeInline(text, 300).replace(/\\*\|/g, "\\|");

/**
 * Fixed template. The model fills in prose, and each piece is sanitised. Links, line numbers and the names in the
 * diagram are ours.
 */
export function renderWalkthrough(w: Walkthrough, snapshot: ReviewSnapshot, repositoryUrl: string): string {
  const link = (p: Place): string => {
    const sha = p.revision === "head" ? snapshot.headSha : snapshot.mergeBaseSha;
    return `[${safeCode(`${p.path}:${p.startLine}-${p.endLine}`)}](${repositoryUrl}/blob/${sha}/${encoded(p.path)}#L${p.startLine}-L${p.endLine})${p.revision === "base" ? " (before this change)" : ""}`;
  };
  const lines = ["# Walkthrough", "", safeMarkdown(w.overview), ""];
  if (w.behaviour.length > 0) {
    lines.push(
      "## What changes",
      "",
      "| Area | Before | After |",
      "|---|---|---|",
      ...w.behaviour.map((b) => `| ${cell(b.area)} | ${cell(b.before)} | ${cell(b.after)} |`),
      "",
    );
  }
  const diagram = flowchart(w.flow);
  if (diagram) lines.push("## How it fits together", "", diagram, "");
  lines.push("## Where to look", "");
  for (const [i, s] of w.stops.entries()) {
    lines.push(
      `### ${i + 1}. ${safeInline(s.title, 120)}`,
      "",
      s.places.map(link).join(" · "),
      "",
      safeMarkdown(s.explanation),
      "",
    );
    if (s.check.trim()) lines.push(`**Check:** ${safeMarkdown(s.check, 500)}`, "");
  }
  if (w.sectionsLeftOut > 0)
    lines.push(`${w.sectionsLeftOut} changed section(s) did not fit and are not described here.`, "");
  lines.push(
    `<sub>Written by a model from the diff at ${safeCode(snapshot.headSha.slice(0, 7))}, to help with reading. Nobody has verified it, and the checks are suggestions and not test results. Verified findings are in the review comments.</sub>`,
  );
  return lines.join("\n");
}

/** A Mermaid diagram, or "" when there are no steps between two different places. */
function flowchart(flow: Walkthrough["flow"]): string {
  const nodes = new Map<string, string>();
  const labels: string[] = [];
  const steps = new Set<string>();
  const node = (p: Place): string => {
    const name = safeLabel(p.symbol ? `${p.symbol} in ${p.path.split("/").at(-1)}` : p.path);
    // Two files can have the same name, so the path decides.
    const key = `${p.path}\0${p.symbol}`;
    const known = nodes.get(key);
    if (known) return known;
    const id = `n${nodes.size + 1}`;
    nodes.set(key, id);
    labels.push(`  ${id}["${name}"]`);
    return id;
  };
  for (const { from, to, label } of flow) {
    if (from.path === to.path && from.symbol === to.symbol) continue;
    const text = safeLabel(label);
    const [a, b] = [node(from), node(to)];
    steps.add(`  ${a} -->${text ? `|"${text}"|` : ""} ${b}`);
  }
  return steps.size === 0 ? "" : ["```mermaid", "flowchart LR", ...labels, ...steps, "```"].join("\n");
}
