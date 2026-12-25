import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as z from "zod/v4";
import { estimateTokens } from "../evidence/store.ts";
import type { ProviderId } from "./catalog.ts";
import { withoutFence } from "./openai.ts";
import { ProviderError, type ModelProvider, type ModelReply, type ModelRequest } from "./provider.ts";

const TIMEOUT_MS = 180_000;
const MAX_OUTPUT_BYTES = 8 * 1024 * 1024;

interface Job {
  args: string[];
  stdin: string;
  env?: Record<string, string>;
}

interface Tool {
  command: string;
  /** Sign-in and location settings that the tool may see. Nothing else from our environment is passed on. */
  env: string[];
  /** Those of them that are credentials, so that the log can mask them. */
  secrets: string[];
  /** Tokens that the tool adds to every prompt. */
  overhead: number;
  job(request: ModelRequest<unknown>, schema: object, schemaFile: string): Job;
  parse(stdout: string, code: number): ModelReply;
}

const SHARED_ENV = [
  "PATH",
  "HOME",
  "USER",
  "LANG",
  "TMPDIR",
  "HTTPS_PROXY",
  "HTTP_PROXY",
  "NO_PROXY",
  "https_proxy",
  "http_proxy",
  "no_proxy",
  "SSL_CERT_FILE",
  "SSL_CERT_DIR",
  "NODE_EXTRA_CA_CERTS",
];

const failed = (what: string, retryable = false) => new ProviderError(what, "unbilled", retryable);

/** Only what we read. The tools are not ours, so every value is checked before it is used. */
interface ToolEvent {
  type?: unknown;
  subtype?: unknown;
  api_error_status?: unknown;
  is_error?: unknown;
  stop_reason?: unknown;
  structured_output?: unknown;
  usage?: Partial<
    Record<
      | "input_tokens"
      | "output_tokens"
      | "cache_read_input_tokens"
      | "cache_creation_input_tokens"
      | "cached_input_tokens"
      | "cache_write_input_tokens",
      unknown
    >
  >;
  item?: { type?: unknown; text?: unknown };
  data?: { content?: unknown; outputTokens?: unknown };
}

function jsonLines(stdout: string): ToolEvent[] {
  return stdout.split("\n").flatMap((line) => {
    if (!line.startsWith("{")) return [];
    try {
      return [JSON.parse(line) as ToolEvent];
    } catch {
      return [];
    }
  });
}

const number = (n: unknown): number => (typeof n === "number" && n >= 0 ? n : 0);

const claudeCode: Tool = {
  command: "claude",
  env: ["CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CONFIG_DIR"],
  secrets: ["CLAUDE_CODE_OAUTH_TOKEN"],
  overhead: 1500,
  job: (r, schema) => ({
    stdin: r.user,
    env: { CLAUDE_CODE_MAX_OUTPUT_TOKENS: String(r.maxOutputTokens), CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1" },
    args: [
      "-p",
      ...["--model", r.model],
      ...["--effort", r.effort],
      // No tools, no settings, no MCP servers, no hooks, nothing written to disk.
      ...["--tools", ""],
      "--restricted",
      "--safe-mode",
      "--strict-mcp-config",
      "--no-session-persistence",
      ...["--system-prompt", r.system],
      ...["--output-format", "json"],
      ...["--json-schema", JSON.stringify(schema)],
    ],
  }),
  parse(stdout) {
    const r = jsonLines(stdout).findLast((x) => x.type === "result");
    if (!r) throw failed("Claude Code gave no result");
    if (r.api_error_status === 401 || r.api_error_status === 403)
      throw failed("Claude Code is not signed in, or the sign-in was refused");
    if (r.api_error_status === 429) throw failed("The Claude plan's usage limit was reached");
    if (r.is_error && !r.usage) throw failed(`Claude Code failed (${String(r.subtype)})`);
    return {
      text: r.structured_output === undefined ? "" : JSON.stringify(r.structured_output),
      stop:
        r.stop_reason === "refusal"
          ? "refused"
          : r.stop_reason === "max_tokens"
            ? "truncated"
            : r.structured_output === undefined
              ? "schema-failed"
              : "complete",
      usage: {
        input: number(r.usage?.input_tokens),
        output: number(r.usage?.output_tokens),
        cacheRead: number(r.usage?.cache_read_input_tokens),
        cacheWrite: number(r.usage?.cache_creation_input_tokens),
      },
    };
  },
};

/** What is left without these cannot read a file or reach the network. */
const CODEX_FEATURES_OFF = [
  "shell_tool",
  "unified_exec",
  "view_image",
  "apps",
  "plugins",
  "multi_agent",
  "goals",
  "image_generation",
  "hooks",
  "browser_use",
  "computer_use",
  "tool_suggest",
  "sleep_tool",
  "skill_mcp_dependency_install",
];

const codex: Tool = {
  command: "codex",
  env: ["CODEX_HOME"],
  secrets: [],
  overhead: 12_000,
  job: (r, _schema, schemaFile) => ({
    stdin: r.user,
    args: [
      "exec",
      ...["-c", `developer_instructions=${JSON.stringify(r.system)}`],
      ...["-c", 'approval_policy="never"'],
      ...["-c", "project_doc_max_bytes=0"],
      "--ignore-user-config",
      "--ignore-rules",
      "--ephemeral",
      "--skip-git-repo-check",
      ...["--sandbox", "read-only"],
      ...CODEX_FEATURES_OFF.flatMap((f) => ["--disable", f]),
      "--no-subagents",
      ...["--web-search", "disabled"],
      ...["--model", r.model],
      ...["--effort", r.effort],
      ...["--output-schema", schemaFile],
      "--json",
      "-",
    ],
  }),
  parse(stdout) {
    const events = jsonLines(stdout);
    const items = events.filter((e) => e.type === "item.completed").map((e) => e.item ?? {});
    // The tools are turned off. If a later version brings one back, its output must not reach a comment.
    if (items.some((i) => !["agent_message", "reasoning", "error"].includes(String(i.type))))
      throw new ProviderError("Codex used a tool, so its reply was thrown away", "ambiguous", false);
    const done = events.findLast((e) => e.type === "turn.completed");
    if (!done) {
      const message = JSON.stringify(events.findLast((e) => e.type === "turn.failed" || e.type === "error") ?? "");
      if (/401|unauthori[sz]ed|log ?in|sign ?in/i.test(message))
        throw failed("Codex is not signed in, or the sign-in was refused");
      if (/usage limit|429|rate limit/i.test(message)) throw failed("The ChatGPT plan's usage limit was reached");
      throw failed("Codex gave no result");
    }
    const text = items.findLast((i) => i.type === "agent_message")?.text;
    const cached = number(done.usage?.cached_input_tokens);
    const written = number(done.usage?.cache_write_input_tokens);
    return {
      text: typeof text === "string" ? text : "",
      stop: "complete",
      usage: {
        input: Math.max(0, number(done.usage?.input_tokens) - cached - written),
        output: number(done.usage?.output_tokens),
        cacheRead: cached,
        cacheWrite: written,
      },
    };
  },
};

const copilot: Tool = {
  command: "copilot",
  env: ["COPILOT_GITHUB_TOKEN", "COPILOT_HOME", "COPILOT_GH_HOST"],
  secrets: ["COPILOT_GITHUB_TOKEN"],
  overhead: 6000,
  job: (r, schema) => ({
    // Copilot has no separate system prompt and no schema option. The gateway checks the reply either way.
    stdin: `${r.system}\n\nReply with one JSON object that matches this JSON Schema, and nothing else:\n${JSON.stringify(schema)}\n\n${r.user}`,
    args: [
      ...["--model", r.model],
      ...["--reasoning-effort", r.effort],
      "--available-tools=",
      "--disable-builtin-mcps",
      "--no-custom-instructions",
      "--no-ask-user",
      "--no-auto-update",
      "--no-color",
      ...["--output-format", "json"],
    ],
  }),
  parse(stdout, code) {
    const events = jsonLines(stdout);
    const messages = events.filter((e) => e.type === "assistant.message");
    if (events.some((e) => String(e.type).startsWith("tool.execution")))
      throw new ProviderError("Copilot used a tool, so its reply was thrown away", "ambiguous", false);
    const text = messages.at(-1)?.data?.content;
    if (code !== 0 || typeof text !== "string") {
      const signedOut = messages.length === 0 && /authenticat|COPILOT_GITHUB_TOKEN/i.test(stdout);
      throw failed(signedOut ? "Copilot is not signed in, or the sign-in was refused" : "Copilot gave no result");
    }
    return {
      text: withoutFence(text),
      stop: "complete",
      // Copilot counts requests, not tokens. The gateway fills in its own estimate for the prompt.
      usage: {
        input: 0,
        output: messages.reduce((n, m) => n + number(m.data?.outputTokens), 0),
        cacheRead: 0,
        cacheWrite: 0,
      },
    };
  },
};

const TOOLS = { "claude-code": claudeCode, codex, copilot } satisfies Partial<Record<ProviderId, Tool>>;
export type CliProviderId = keyof typeof TOOLS;
export const SIGN_IN_SECRETS: string[] = Object.values(TOOLS).flatMap((tool) => tool.secrets);

export const cliInstalled = (id: CliProviderId): boolean =>
  Bun.which(TOOLS[id].command, { PATH: process.env["PATH"] ?? "" }) !== null;
export const cliCommand = (id: CliProviderId): string => TOOLS[id].command;

/**
 * Runs the vendor's own, unmodified command line tool, which signs in by itself. We never read, store or
 * forward the subscription's credentials, and never call the vendor's API with them.
 *
 * These tools are agents. Every tool of theirs is turned off, because the prompt holds code from strangers.
 */
export class CliProvider implements ModelProvider {
  readonly name: string;
  private readonly tool: Tool;
  /** The first call runs alone, so that a stale sign-in is refreshed once and not by several processes at a time. */
  private first: Promise<unknown> | null = null;

  constructor(id: CliProviderId) {
    this.name = id;
    this.tool = TOOLS[id];
  }

  async generate<T>(request: ModelRequest<T>, signal: AbortSignal): Promise<ModelReply> {
    if (this.first) {
      await this.first;
      return this.run(request, signal);
    }
    const attempt = this.run(request, signal);
    this.first = attempt.catch(() => {});
    return attempt;
  }

  async countTokens<T>(request: ModelRequest<T>): Promise<number> {
    return (
      this.tool.overhead +
      estimateTokens(request.system + request.user + JSON.stringify(z.toJSONSchema(request.schema)))
    );
  }

  private async run<T>(request: ModelRequest<T>, signal: AbortSignal): Promise<ModelReply> {
    if (signal.aborted) throw failed("Request cancelled");
    // An empty directory, so that there is nothing to find even for a tool that looks around.
    const dir = await mkdtemp(join(tmpdir(), "deep-review-cli-"));
    try {
      // Claude Code refuses a schema that names its dialect.
      const { $schema: _, ...schema } = z.toJSONSchema(request.schema);
      const schemaFile = join(dir, "schema.json");
      await Bun.write(schemaFile, JSON.stringify(schema));
      const job = this.tool.job(request, schema, schemaFile);
      const env: Record<string, string> = { ...job.env };
      for (const name of [...SHARED_ENV, ...this.tool.env]) if (process.env[name]) env[name] = process.env[name];

      const timeout = AbortSignal.timeout(TIMEOUT_MS);
      const proc = Bun.spawn([this.tool.command, ...job.args], {
        cwd: dir,
        env,
        stdin: Buffer.from(job.stdin),
        stdout: "pipe",
        // Can quote the prompt, so it is not logged.
        stderr: "ignore",
        signal: AbortSignal.any([signal, timeout]),
        killSignal: "SIGKILL",
        maxBuffer: MAX_OUTPUT_BYTES,
      });
      const [stdout, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
      if (signal.aborted) throw new ProviderError("Request cancelled", "ambiguous", false);
      if (timeout.aborted) throw new ProviderError("Request timed out", "ambiguous", true);
      const reply = this.tool.parse(stdout, code);
      if (reply.usage.input + reply.usage.cacheRead + reply.usage.cacheWrite === 0)
        reply.usage.input = await this.countTokens(request);
      return reply;
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
}
