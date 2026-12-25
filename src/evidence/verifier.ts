import type { Config } from "../config/schema.ts";
import type { Candidate, ChangeUnit, VerifiedCandidate } from "../contracts.ts";
import { isSerious, SEVERITY_RANK } from "../contracts.ts";
import { resolveAnchor } from "../diff/anchor.ts";
import type { FileDiff } from "../diff/parser.ts";
import type { Retriever } from "../retrieval/retriever.ts";
import type { EvidenceStore } from "./store.ts";

export type GateResult = { ok: true; finding: VerifiedCandidate } | { ok: false; gate: string; reason: string };

export interface VerifierContext {
  store: EvidenceStore;
  retriever: Retriever;
  units: Map<string, ChangeUnit>;
  files: Map<string, FileDiff>;
  config: Config;
  /** IDs each unit's reviewer was shown. Citing anything else is fabrication. */
  shown: Map<string, ReadonlySet<string>>;
}

/** Everything about a finding that can be checked without a model. Runs before any money is spent on judging. */
export async function verifyStructure(c: Candidate, ctx: VerifierContext): Promise<GateResult> {
  const fail = (gate: string, reason: string): GateResult => ({ ok: false, gate, reason });

  if (!ctx.config.categories[c.category]) return fail("category", `category ${c.category} is disabled`);
  for (const [name, text] of Object.entries({
    title: c.title,
    claim: c.claim,
    trigger: c.triggerCondition,
    impact: c.impact,
  })) {
    if (text.trim().length < 3) return fail("schema", `${name} is empty`);
  }

  const unit = ctx.units.get(c.unitId);
  const file = unit && ctx.files.get(unit.path);
  if (!unit || !file) return fail("file", "the finding does not belong to a changed file");

  const shown = ctx.shown.get(c.unitId);
  const evidenceIds: string[] = [];
  for (const id of c.evidenceIds) {
    if (!ctx.store.get(id) || !shown?.has(id)) {
      // One wrong reference among several does not make a serious defect go away. Without a real place, it does.
      if (isSerious(c) && id !== c.anchorEvidenceId) continue;
      return fail("evidence", `cites ${safeId(id)}, which was not in the evidence`);
    }
    evidenceIds.push(id);
    if (!(await ctx.store.verify(id))) return fail("evidence", `${id} no longer matches the commit`);
  }

  const evidence = ctx.store.get(c.anchorEvidenceId)!;
  const anchored = resolveAnchor(c.anchorQuote, evidence, unit, file, ctx.store.display);
  if (!anchored.ok) return fail("anchor", anchored.reason);

  const symbols: string[] = [];
  const unknownNames: string[] = [];
  for (const symbol of c.symbols.slice(0, 20)) {
    if (await ctx.retriever.exists(symbol)) symbols.push(symbol);
    // "Nothing calls requireOwner" names what is missing. The judge is told, and decides.
    else if (isSerious(c)) unknownNames.push(symbol);
    else return fail("symbol", `names a symbol that does not exist in either revision`);
  }

  return {
    ok: true,
    finding: {
      ...c,
      evidenceIds,
      symbols,
      ...(unknownNames.length > 0 ? { unknownNames } : {}),
      anchor: anchored.anchor,
      symbol: unit.symbol,
      priority: priority(c, unit),
    },
  };
}

const safeId = (id: string): string => (/^E-\d{1,5}$/.test(id) ? id : "an unknown ID");

/** Decides who is judged first when the budget is tight. High-risk code goes ahead of a loud severity claim. */
function priority(c: Candidate, unit: ChangeUnit): number {
  return unit.riskScore + SEVERITY_RANK[c.severity] * 15 + (c.origin === "llm" ? 0 : 10) - c.assumptions.length * 5;
}
