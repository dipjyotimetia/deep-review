import { parseDocument } from "yaml";
import * as z from "zod/v4";
import { sha256 } from "../security/hash.ts";
import { ConfigSchema, PROFILES, type Config, type Profile } from "./schema.ts";

type Json = { [key: string]: unknown };

/** Profile values sit between the schema defaults and what the repository wrote explicitly. */
const PROFILE_OVERRIDES: Record<Profile, Json> = {
  economy: {
    review: { "max-inline-comments": 5 },
    budget: { "max-cost-usd": 0.05, "timeout-seconds": 170, "max-model-calls": 15, "max-escalations": 0 },
    context: { "max-dependency-depth": 1, "max-tokens-per-unit": 6000 },
    verification: { counterexamples: "off", "second-judge": "off" },
  },
  balanced: {},
  deep: {
    review: { "max-inline-comments": 20 },
    budget: { "max-cost-usd": 0.5, "timeout-seconds": 870, "max-model-calls": 80, "max-escalations": 6 },
    context: { "max-dependency-depth": 3, "max-tokens-per-unit": 20_000 },
    verification: { counterexamples: "all", "second-judge": "high-and-critical", "semantic-rerank": true },
  },
};

export interface ConfigOverrides {
  profile?: string;
  /** Sets models.provider. */
  provider?: string;
  maxCostUsd?: number;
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

export function parseConfig(yamlText: string | null, overrides: ConfigOverrides = {}): Config {
  let raw: unknown = {};
  if (yamlText?.trim()) {
    const doc = parseDocument(yamlText, { merge: false });
    if (doc.errors.length > 0) throw new ConfigError(`Invalid YAML: ${doc.errors[0]!.message}`);
    try {
      raw = doc.toJS({ maxAliasCount: 20 }) ?? {};
    } catch (error) {
      throw new ConfigError(`Invalid YAML: ${(error as Error).message}`);
    }
  }
  if (!isObject(raw)) throw new ConfigError("The configuration must be a YAML mapping");

  const written = isObject(raw.review) ? raw.review.profile : undefined;
  const profile = overrides.profile ?? written ?? "balanced";
  if (!PROFILES.includes(profile as Profile)) {
    throw new ConfigError(`Unknown profile "${String(profile)}". Use one of: ${PROFILES.join(", ")}`);
  }
  let merged = merge(PROFILE_OVERRIDES[profile as Profile], raw);
  merged = merge(merged, { review: { profile } });
  if (overrides.provider !== undefined) merged = merge(merged, { models: { provider: overrides.provider } });
  if (overrides.maxCostUsd !== undefined) merged = merge(merged, { budget: { "max-cost-usd": overrides.maxCostUsd } });

  const result = ConfigSchema.safeParse(merged);
  if (!result.success) throw new ConfigError(`Invalid configuration:\n${z.prettifyError(result.error)}`);
  return result.data;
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
