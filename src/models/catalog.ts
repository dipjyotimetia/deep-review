/** Every way to reach a model. The last three run the vendor's own command line tool with the user's own sign-in. */
export const PROVIDERS = ["anthropic", "openai", "gemini", "openai-compatible", "claude-code", "codex", "copilot"] as const;
export type ProviderId = (typeof PROVIDERS)[number];

/** Covered by a plan instead of billed per token. */
export const isSubscription = (id: ProviderId): boolean => id === "claude-code" || id === "codex" || id === "copilot";

/** "small" proposes, "strong" judges. Providers that are missing here need explicit models. */
export const DEFAULT_MODELS: Partial<Record<ProviderId, { small: string; strong: string }>> = {
  anthropic: { small: "claude-haiku-5-5", strong: "claude-sonnet-5-6" },
  "claude-code": { small: "claude-haiku-5-5", strong: "claude-sonnet-5-6" },
  openai: { small: "gpt-6-luna", strong: "gpt-6.2-sol" },
  codex: { small: "gpt-6-luna", strong: "gpt-6.2-sol" },
  gemini: { small: "gemini-3.5-flash-lite", strong: "gemini-3.8-flash" },
  copilot: { small: "claude-haiku-5.5", strong: "claude-sonnet-5.5" },
};
