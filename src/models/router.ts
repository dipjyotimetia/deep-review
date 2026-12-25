import { PriceTable } from "../budget/pricing.ts";
import { ConfigError } from "../config/load.ts";
import type { Config } from "../config/schema.ts";
import { AnthropicProvider } from "./anthropic.ts";
import { isSubscription, type ProviderId } from "./catalog.ts";
import { cliCommand, cliInstalled, CliProvider } from "./cli.ts";
import { GeminiProvider } from "./gemini.ts";
import { OpenAICompatibleProvider, OpenAIProvider } from "./openai.ts";
import { ProviderError, type ModelProvider, type ModelReply, type ModelRequest } from "./provider.ts";

export const KEYED = ["anthropic", "openai", "gemini", "openai-compatible"] as const;
export type KeyedProvider = (typeof KEYED)[number];

export interface Credentials {
  keys: Partial<Record<KeyedProvider, string>>;
  /** Only for tests and proxies that the operator runs. A configuration file cannot set these. */
  baseUrls?: Partial<Record<KeyedProvider, string>>;
}

/** Nothing to sign in with. The review is skipped, because Dependabot and forks never get secrets. */
export class MissingCredentials extends Error {}

const ROLES = ["generator", "direct-reviewer", "adversary", "judge", "escalation", "reranker"] as const;

export const providersOf = (config: Config): ProviderId[] => [...new Set(ROLES.map((r) => config.models[r].provider))];

/** Sends each request to the provider that the configuration names for it. There is no fallback to another one. */
export class ProviderRouter implements ModelProvider {
  readonly name = "router";
  private readonly providers = new Map<ProviderId, ModelProvider>();

  constructor(config: Config, credentials: Credentials) {
    // Without a price there is no budget, so this is said before anything is spent.
    const prices = new PriceTable(config.models.pricing);
    for (const role of ROLES) {
      const { provider, model } = config.models[role];
      if (!isSubscription(provider) && !prices.has(model))
        throw new ConfigError(`No price is known for model "${model}". Add it under models.pricing`);
    }
    const missing: string[] = [];
    for (const id of providersOf(config)) {
      const provider = create(id, config, credentials);
      if (provider) this.providers.set(id, provider);
      else missing.push(id);
    }
    if (missing.length === 0) return;
    const names = missing.map((id) => `"${id}"`).join(", ");
    if (this.providers.size === 0) throw new MissingCredentials(`no credentials for the model provider ${names}`);
    throw new ConfigError(`The configuration uses the model provider ${names}, but there are no credentials for it`);
  }

  async generate<T>(request: ModelRequest<T>, signal: AbortSignal): Promise<ModelReply> {
    return this.of(request).generate(request, signal);
  }

  async countTokens<T>(request: ModelRequest<T>, signal: AbortSignal): Promise<number> {
    return this.of(request).countTokens(request, signal);
  }

  private of<T>(request: ModelRequest<T>): ModelProvider {
    const provider = this.providers.get(request.provider);
    if (!provider) throw new ProviderError(`The provider "${request.provider}" is not set up`, "unbilled", false);
    return provider;
  }
}

function create(id: ProviderId, config: Config, { keys, baseUrls }: Credentials): ModelProvider | null {
  switch (id) {
    case "anthropic":
      return keys.anthropic ? new AnthropicProvider(keys.anthropic, baseUrls?.anthropic) : null;
    case "openai":
      return keys.openai ? new OpenAIProvider(keys.openai, baseUrls?.openai) : null;
    case "gemini":
      return keys.gemini ? new GeminiProvider(keys.gemini, baseUrls?.gemini) : null;
    case "openai-compatible":
      // A server on the same machine may not need a key.
      return new OpenAICompatibleProvider(
        keys["openai-compatible"] ?? "",
        baseUrls?.["openai-compatible"] ?? config.models["base-url"]!,
      );
    case "claude-code":
    case "codex":
    case "copilot":
      if (!cliInstalled(id))
        throw new ConfigError(`The provider "${id}" needs the "${cliCommand(id)}" command, which is not installed`);
      return new CliProvider(id);
  }
}
