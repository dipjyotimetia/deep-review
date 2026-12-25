import explainPrompt from "../../prompts/explain.md" with { type: "text" };
import type { Config } from "../config/schema.ts";
import { WalkthroughSchema, type ChangeUnit, type Evidence, type WalkthroughReply } from "../contracts.ts";
import type { ModelGateway } from "../models/gateway.ts";
import { roleSettings } from "../models/provider.ts";
import type { EvidenceBundle } from "../retrieval/retriever.ts";
import { byRisk, changesOf, material } from "../reviewers/generate.ts";
import type { EvidenceRenderer } from "../reviewers/prompt.ts";

/** Where something is, from our own data. It never holds source code. */
export type Place = Pick<Evidence, "path" | "revision" | "startLine" | "endLine" | "symbol">;

export interface Walkthrough {
  overview: string;
  behaviour: WalkthroughReply["behaviour"];
  stops: { title: string; explanation: string; check: string; places: Place[] }[];
  flow: { from: Place; to: Place; label: string }[];
  /** Changed sections that did not fit into the prompt. */
  sectionsLeftOut: number;
}

/** It describes the whole pull request, so it gets the room of more than one unit. */
const UNITS_OF_ROOM = 2;
const MAX_STOPS = 8;
const MAX_PLACES = 4;
const MAX_ROWS = 8;
const MAX_STEPS = 12;

/** From here on, one file is long enough to need a guide. */
const LONG_CHANGE = 150;
/** A change that is spread out needs one sooner. */
const SPREAD = { files: 2, units: 4, lines: 40 };

/** Whether a person would have to piece this change together. The model can still say no, but is only asked when this says yes. */
export function needsExplaining(units: ChangeUnit[]): boolean {
  const lines = units.reduce((n, u) => n + u.addedLines.length + u.removedLines.length, 0);
  if (lines >= LONG_CHANGE) return true;
  return (
    new Set(units.map((u) => u.path)).size >= SPREAD.files && units.length >= SPREAD.units && lines >= SPREAD.lines
  );
}

export interface WriteContext {
  gateway: ModelGateway;
  renderer: EvidenceRenderer;
  config: Config;
  pullRequest: { title: string; body: string };
}

/** Null when there is nothing worth publishing. */
export async function writeWalkthrough(
  units: ChangeUnit[],
  bundles: Map<string, EvidenceBundle>,
  ctx: WriteContext,
): Promise<Walkthrough | null> {
  const pkg = changesOf([...units].sort(byRisk), bundles, UNITS_OF_ROOM * ctx.config.context["max-tokens-per-unit"]);
  if (pkg.units.length === 0) return null;
  const reply = await ctx.gateway.call(
    {
      task: "explain",
      ...roleSettings(ctx.config.models.generator),
      system: explainPrompt,
      cacheSystem: false,
      user: material(pkg, ctx),
      schema: WalkthroughSchema,
    },
    "judgement",
  );
  return settle(reply, pkg.evidence, units.length - pkg.units.length);
}

/** Keeps what points at code that the model was shown. A stop without a place could be about anything. */
export function settle(reply: WalkthroughReply, shown: Evidence[], sectionsLeftOut: number): Walkthrough | null {
  const places = new Map(shown.map((e) => [e.id, place(e)]));
  const stops = reply.stops
    .map(({ evidence_ids, ...stop }) => ({
      ...stop,
      places: [...new Set(evidence_ids)].flatMap((id) => places.get(id) ?? []).slice(0, MAX_PLACES),
    }))
    .filter((s) => s.places.length > 0 && s.title.trim() && s.explanation.trim())
    .slice(0, MAX_STOPS);
  if (!reply.useful || !reply.overview.trim() || stops.length === 0) return null;
  const flow = reply.flow.flatMap(({ from, to, label }) => {
    const [a, b] = [places.get(from), places.get(to)];
    return a && b ? [{ from: a, to: b, label }] : [];
  });
  return {
    overview: reply.overview,
    behaviour: reply.behaviour.slice(0, MAX_ROWS),
    stops,
    flow: flow.slice(0, MAX_STEPS),
    sectionsLeftOut,
  };
}

const place = ({ path, revision, startLine, endLine, symbol }: Evidence): Place => ({
  path,
  revision,
  startLine,
  endLine,
  symbol,
});
