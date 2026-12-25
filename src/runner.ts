import * as core from "@actions/core";
import { basicCredential } from "./git/repo.ts";
import type { KeyedProvider } from "./models/router.ts";
import type { ReviewStatus } from "./contracts.ts";
import { redactSecrets, revealInvisible } from "./security/text.ts";
import type { LogLevel } from "./telemetry/telemetry.ts";

/** Everything the actions exchange with the runner: inputs, outputs, masks and log lines. */

export type Input =
  | "github-token"
  | `${KeyedProvider}-api-key`
  | "provider"
  | "profile"
  | "max-cost-usd"
  | "config-path"
  | "sarif-files"
  | "bot-login"
  | "dry-run"
  | "force"
  | "plan-path"
  | "results-path";

interface Outputs {
  status: ReviewStatus;
  findings: number;
  gate: "passed" | "failed";
  "cost-usd": string;
  "report-path": string;
  "sarif-path": string;
  "reproduction-plan-path": string;
  "results-path": string;
  confirmed: number;
}

export const env = (name: string): string => process.env[name]?.trim() ?? "";

/** Composite actions do not turn inputs into INPUT_* variables, so each action.yml maps them one by one. */
export const inputVariable = (name: string): string => `DEEP_REVIEW_${name.toUpperCase().replaceAll("-", "_")}`;
export const input = (name: Input): string => env(inputVariable(name));

/** Anything but true and false is refused. Taking "yes" for false would publish what was meant as a dry run. */
export function flag(name: Input): boolean {
  const value = input(name).toLowerCase();
  if (value !== "" && value !== "true" && value !== "false") throw new Error(`${name} must be true or false`);
  return value === "true";
}

export function required(value: string, label: string): string {
  if (!value) throw new Error(`${label} is not set`);
  return value;
}

export function setOutput<K extends keyof Outputs>(name: K, value: Outputs[K]): void {
  core.setOutput(name, value);
}

/** The runner only knows secrets as they are stored. Every other form that we make of them has to be named. */
export function maskToken(token: string): void {
  if (!token) return;
  core.setSecret(token);
  core.setSecret(basicCredential(token));
}

/** Short values are settings such as "1", and masking those would make the log unreadable. */
export function maskHeaders(headers: Record<string, string>): void {
  for (const value of Object.values(headers))
    for (const part of new Set([value, ...value.split(/\s+/)])) if (part.length >= 8) core.setSecret(part);
}

/**
 * Error texts can quote what git, docker or a provider answered. Next to commands at the start of a line, the runner
 * looks for the older "##[" anywhere in it.
 */
export const safeLog = (text: string): string => redactSecrets(revealInvisible(text)).replaceAll("##[", "## [");

export function logLine(line: string, level: LogLevel): void {
  const text = safeLog(line);
  if (level === "error") core.error(text);
  else if (level === "warn") core.warning(text);
  // Without step debugging the runner hides debug lines, also when the configuration asks for them.
  else if (level === "debug" && core.isDebug()) core.debug(text);
  else core.info(text);
}

export const notice = (text: string): void => core.notice(safeLog(text));

export const fail = (error: unknown): void =>
  core.setFailed(safeLog(error instanceof Error ? error.message : String(error)));

/** For what generated tests print. The runner ignores commands until it sees the random word again. */
export function logUntrusted(text: string): void {
  const word = crypto.randomUUID();
  process.stdout.write(`::stop-commands::${word}\n${redactSecrets(text)}\n::${word}::\n`);
}

export function cancellation(): AbortSignal {
  const cancel = new AbortController();
  for (const signal of ["SIGINT", "SIGTERM"] as const)
    process.once(signal, () => cancel.abort(new Error("The workflow was cancelled")));
  return cancel.signal;
}
