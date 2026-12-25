/** Every way to reach a model. The last three run the vendor's own command line tool with the user's own sign-in. */
export const PROVIDERS = [
  "anthropic",
  "openai",
  "gemini",
  "openai-compatible",
  "claude-code",
  "codex",
  "copilot",
] as const;
export type ProviderId = (typeof PROVIDERS)[number];

/** Covered by a plan instead of billed per token. */
export const isSubscription = (id: ProviderId): boolean => id === "claude-code" || id === "codex" || id === "copilot";

/** Who trained the models. Two providers of one vendor share their blind spots. Null when nobody can tell. */
const VENDOR: Record<ProviderId, "anthropic" | "openai" | "gemini" | null> = {
  anthropic: "anthropic",
  "claude-code": "anthropic",
  openai: "openai",
  codex: "openai",
  gemini: "gemini",
  // Its default models are Claude.
  copilot: "anthropic",
  "openai-compatible": null,
};

/**
 * Who judges what `primary` proposed. Vendors with a key are taken in a fixed order, so the choice does not
 * change from one review to the next. The second opinion comes from a third vendor, or else from the first one,
 * so that a critical finding always has the approval of two.
 */
export function crossVendor(
  primary: ProviderId,
  withKey: readonly ProviderId[],
): { judge: ProviderId; escalation: ProviderId } | null {
  // Without its own key the review is skipped, and that should not turn into half a review.
  if (VENDOR[primary] === null || !(isSubscription(primary) || withKey.includes(primary))) return null;
  const others = (["openai", "gemini", "anthropic"] as const).filter(
    (id) => withKey.includes(id) && VENDOR[id] !== VENDOR[primary],
  );
  return others.length === 0 ? null : { judge: others[0]!, escalation: others[1] ?? primary };
}

/**
 * "small" proposes, "strong" judges and reads high-risk code, and "top" gives the second opinion on serious
 * findings when the budget is large enough. Providers that are missing here need explicit models.
 */
export const DEFAULT_MODELS: Partial<Record<ProviderId, { small: string; strong: string; top?: string }>> = {
  anthropic: { small: "claude-haiku-5-5", strong: "claude-sonnet-5-6", top: "claude-opus-5-6" },
  "claude-code": { small: "claude-haiku-5-5", strong: "claude-sonnet-5-6", top: "claude-opus-5-6" },
  openai: { small: "gpt-6-luna", strong: "gpt-6.2-sol", top: "gpt-6.3-astra" },
  codex: { small: "gpt-6-luna", strong: "gpt-6.2-sol", top: "gpt-6.3-astra" },
  gemini: { small: "gemini-3.5-flash-lite", strong: "gemini-3.8-flash", top: "gemini-4-argon" },
  // Plans differ in which larger models they include.
  copilot: { small: "claude-haiku-5.5", strong: "claude-sonnet-5.5" },
};
