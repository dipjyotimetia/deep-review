import { parseDocument, type YAMLError } from "yaml";
import * as z from "zod/v4";
import { crossVendor, DEFAULT_MODELS, isSubscription, PROVIDERS, type ProviderId } from "../models/catalog.ts";
import { sha256 } from "../security/hash.ts";
import { ConfigSchema, MAX_MODEL_CALLS, PROFILES, ROLES, type Config, type Profile } from "./schema.ts";

type Json = { [key: string]: unknown };

/**
 * Profile values sit between the schema defaults and what the repository wrote explicitly.
 * Where the budgets come from is in docs/architecture.md.
 */
const PROFILE_OVERRIDES: Record<Profile, Json> = {
  economy: {
    review: { "max-inline-comments": 5, "strong-reader": "high-risk" },
    budget: { "max-cost-usd": 0.25, "timeout-seconds": 240, "max-model-calls": 80, "max-escalations": 0 },
    context: { "max-dependency-depth": 1, "max-tokens-per-unit": 6000 },
    verification: { counterexamples: "off", "second-judge": "off", "second-look": false },
  },
  balanced: {},
  deep: {
    review: { "max-inline-comments": 20 },
    budget: { "max-cost-usd": 10, "timeout-seconds": 1500, "max-model-calls": 500, "max-escalations": 10 },
    context: { "max-dependency-depth": 3, "max-tokens-per-unit": 20_000 },
    verification: { counterexamples: "all", "second-judge": "high-and-critical", "semantic-rerank": true },
  },
};

/** A plan is paid for already, so its reviews may use more. This is what the usage would cost at API prices. */
const SUBSCRIPTION_COST_USD: Record<Profile, number> = { economy: 1, balanced: 5, deep: 25 };

/**
 * From this budget on, the largest model gives the second opinion. In a smaller one the worst case of that request
 * does not fit, and the finding would be lost.
 */
const TOP_MODEL_FROM_USD = 2;

export interface ConfigOverrides {
  profile?: string;
  /** Sets models.provider. */
  provider?: string;
  maxCostUsd?: number;
  /** Providers that the action was given a key for. */
  withKey?: readonly ProviderId[];
}

export class ConfigError extends Error {}

const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

function merge(under: Json, over: Json): Json {
  const out: Json = { ...under };
  for (const [key, value] of Object.entries(over)) {
    const existing = out[key];
    out[key] = isObject(existing) && isObject(value) ? merge(existing, value) : value;
  }
  return out;
}

/** The parser's own message quotes the lines around the mistake, and those must not get into a log or a report. */
function describeYamlError({ code, linePos }: YAMLError): string {
  const at = linePos?.[0];
  return `Invalid YAML: ${code.toLowerCase().replaceAll("_", " ")}${at ? ` at line ${at.line}, column ${at.col}` : ""}`;
}

export function parseConfig(yamlText: string | null, overrides: ConfigOverrides = {}): Config {
  let raw: unknown = {};
  if (yamlText?.trim()) {
    // Its warnings quote the file and go straight to the log.
    const doc = parseDocument(yamlText, { merge: false, logLevel: "error" });
    if (doc.errors.length > 0) throw new ConfigError(describeYamlError(doc.errors[0]!));
    try {
      raw = doc.toJS({ maxAliasCount: 20 }) ?? {};
    } catch {
      throw new ConfigError("Invalid YAML: an alias is unknown or used too often");
    }
  }
  if (!isObject(raw)) throw new ConfigError("The configuration must be a YAML mapping");

  const written = isObject(raw["review"]) ? raw["review"]["profile"] : undefined;
  const profile = overrides.profile ?? written ?? "balanced";
  if (!PROFILES.includes(profile as Profile)) {
    throw new ConfigError(`Unknown profile ${JSON.stringify(profile)}. Use one of: ${PROFILES.join(", ")}`);
  }
  let merged = merge(PROFILE_OVERRIDES[profile as Profile], raw);
  merged = merge(merged, { review: { profile } });
  if (overrides.provider !== undefined) merged = merge(merged, { models: { provider: overrides.provider } });
  if (overrides.maxCostUsd !== undefined) merged = merge(merged, { budget: { "max-cost-usd": overrides.maxCostUsd } });

  merged = pickJudges(merged, overrides.withKey ?? []);
  merged = raiseForPlans(merged, profile as Profile, raw, overrides);
  merged = scaleCalls(merged, raw, profile as Profile);
  merged = pickTopModel(merged, profile as Profile);

  const result = ConfigSchema.safeParse(merged);
  if (!result.success) throw new ConfigError(`Invalid configuration:\n${z.prettifyError(result.error)}`);
  return result.data;
}

const section = (json: Json, key: string): Json => (isObject(json[key]) ? json[key] : {});

/** Anything else is a mistake that the schema reports, so it must not be replaced. */
const canHold = (json: Json, key: string): boolean => json[key] === undefined || isObject(json[key]);

const usualBudget = (profile: Profile) => ConfigSchema.parse(PROFILE_OVERRIDES[profile]).budget;

/** The provider of a role before the schema fills in the rest. */
const providerOf = (merged: Json, role: (typeof ROLES)[number]): ProviderId | undefined => {
  const models = section(merged, "models");
  const name = section(models, role)["provider"] ?? models["provider"] ?? "anthropic";
  return PROVIDERS.find((p) => p === name);
};

/** Only when a plan covers every role. One role with an API key is enough to turn this budget into a bill. */
function raiseForPlans(merged: Json, profile: Profile, raw: Json, overrides: ConfigOverrides): Json {
  const written = overrides.maxCostUsd !== undefined || section(raw, "budget")["max-cost-usd"] !== undefined;
  const covered = ROLES.every((role) => {
    const provider = providerOf(merged, role);
    return provider !== undefined && isSubscription(provider);
  });
  if (written || !covered || !canHold(merged, "budget")) return merged;
  return merge(merged, { budget: { "max-cost-usd": SUBSCRIPTION_COST_USD[profile] } });
}

/** A model that somebody chose stays. */
function pickTopModel(merged: Json, profile: Profile): Json {
  const cost = section(merged, "budget")["max-cost-usd"] ?? usualBudget(profile)["max-cost-usd"];
  const provider = providerOf(merged, "escalation");
  const top = provider && DEFAULT_MODELS[provider]?.top;
  const models = section(merged, "models");
  if (!canHold(merged, "models") || !canHold(models, "escalation")) return merged;
  const written = section(models, "escalation")["model"] !== undefined;
  if (!top || written || typeof cost !== "number" || cost < TOP_MODEL_FROM_USD) return merged;
  return merge(merged, { models: { escalation: { model: top } } });
}

/**
 * More money alone does not help once the calls run out, so a larger budget comes with more of them. A smaller one
 * keeps the calls of the profile, because the money ends the review by itself.
 */
function scaleCalls(merged: Json, raw: Json, profile: Profile): Json {
  const cost = section(merged, "budget")["max-cost-usd"];
  const written = section(raw, "budget")["max-model-calls"] !== undefined;
  // Anything that is not a number is a mistake that the schema reports.
  if (written || typeof cost !== "number") return merged;
  const usual = usualBudget(profile);
  const calls = Math.round(usual["max-model-calls"] * Math.max(1, cost / usual["max-cost-usd"]));
  return merge(merged, { budget: { "max-model-calls": Math.min(MAX_MODEL_CALLS, calls) } });
}

/** Settled before anything runs, so the digest covers it. This is a choice, and never a fallback after an error. */
function pickJudges(merged: Json, withKey: readonly ProviderId[]): Json {
  const models = merged["models"] ?? {};
  // Anything else is a mistake that the schema reports.
  if (!isObject(models) || (models["cross-vendor-judge"] ?? true) !== true) return merged;
  const primary = PROVIDERS.find((p) => p === (models["provider"] ?? "anthropic"));
  const pick = primary && crossVendor(primary, withKey);
  if (!pick) return merged;
  const untouched = (role: unknown) =>
    role === undefined || (isObject(role) && role["provider"] === undefined && role["model"] === undefined);
  // A judge that somebody chose may already be from the vendor that would be picked for the second opinion.
  if (!untouched(models["judge"])) return merged;
  const chosen: Json = { judge: { provider: pick.judge } };
  if (untouched(models["escalation"])) chosen["escalation"] = { provider: pick.escalation };
  return merge(merged, { models: chosen });
}

const canonical = (value: unknown): unknown =>
  Array.isArray(value)
    ? value.map(canonical)
    : isObject(value)
      ? Object.fromEntries(
          Object.keys(value)
            .sort()
            .map((k) => [k, canonical(value[k])]),
        )
      : value;

/** Covers the rule documents too: changing CLAUDE.md on the base branch changes the review. */
export function configDigest(config: Config, rulesText: string): string {
  return sha256(JSON.stringify(canonical(config)) + "\0" + rulesText);
}
