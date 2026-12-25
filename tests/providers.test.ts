import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmod, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as z from "zod/v4";
import { PriceTable } from "../src/budget/pricing.ts";
import { parseConfig } from "../src/config/load.ts";
import type { ProviderId } from "../src/models/catalog.ts";
import { AnthropicProvider } from "../src/models/anthropic.ts";
import { CliProvider, type CliProviderId } from "../src/models/cli.ts";
import { GeminiProvider } from "../src/models/gemini.ts";
import { OpenAICompatibleProvider, OpenAIProvider } from "../src/models/openai.ts";
import type { ModelRequest } from "../src/models/provider.ts";
import { MissingCredentials, ProviderRouter, providersOf } from "../src/models/router.ts";

const signal = new AbortController().signal;
const request = (provider: ProviderId, model: string): ModelRequest<{ ok: boolean }> => ({
  task: "judge",
  provider,
  model,
  effort: "max",
  maxOutputTokens: 900,
  system: "SYSTEM",
  cacheSystem: false,
  user: "USER",
  schema: z.object({ ok: z.boolean() }),
});

let seen: { path: string; headers: Headers; body: any }[] = [];
let answer: () => Response = () => Response.json({});
const server = Bun.serve({
  port: 0,
  async fetch(req) {
    seen.push({ path: new URL(req.url).pathname, headers: req.headers, body: await req.json() });
    return answer();
  },
});
const url = `http://localhost:${server.port}`;
afterAll(() => server.stop(true));
beforeEach(() => void (seen = []));

describe("anthropic", () => {
  test("caches the part of a prompt that the next pass repeats, and only that", async () => {
    answer = () =>
      Response.json({
        id: "m",
        type: "message",
        role: "assistant",
        model: "m",
        stop_reason: "end_turn",
        stop_sequence: null,
        content: [{ type: "text", text: '{"ok":true}' }],
        usage: { input_tokens: 1, output_tokens: 1 },
      });
    const provider = new AnthropicProvider("k", url);
    await provider.generate({ ...request("anthropic", "m"), user: "EVIDENCE task", sharedPrefix: 9 }, signal);
    await provider.generate(request("anthropic", "m"), signal);
    expect(seen.map((s) => s.body.messages[0].content)).toEqual([
      [
        { type: "text", text: "EVIDENCE ", cache_control: { type: "ephemeral" } },
        { type: "text", text: "task" },
      ],
      "USER",
    ]);
  });
});

describe("openai", () => {
  const response = (over = {}) =>
    Response.json({
      id: "r",
      object: "response",
      status: "completed",
      model: "m",
      incomplete_details: null,
      output: [
        {
          type: "message",
          id: "m",
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: '{"ok":true}', annotations: [] }],
        },
      ],
      usage: {
        input_tokens: 1000,
        input_tokens_details: { cached_tokens: 200, cache_write_tokens: 100 },
        output_tokens: 50,
        output_tokens_details: { reasoning_tokens: 40 },
        total_tokens: 1050,
      },
      ...over,
    });
  const provider = new OpenAIProvider("k", `${url}/v1`);
  test("sends a strict schema, no tools, and asks not to store the request", async () => {
    answer = response;
    const reply = await provider.generate(request("openai", "gpt-6-luna"), signal);
    expect(reply).toEqual({
      text: '{"ok":true}',
      stop: "complete",
      usage: { input: 700, output: 50, cacheRead: 200, cacheWrite: 100 },
    });
    expect(seen[0]!.body).toMatchObject({
      model: "gpt-6-luna",
      instructions: "SYSTEM",
      input: "USER",
      store: false,
      max_output_tokens: 900,
      reasoning: { effort: "max" },
      text: { format: { type: "json_schema", strict: true, schema: { additionalProperties: false } } },
    });
    for (const key of ["tools", "temperature", "top_p"]) expect(seen[0]!.body).not.toHaveProperty(key);
  });
  test("tells cut-off replies and refusals apart", async () => {
    answer = () => response({ status: "incomplete", incomplete_details: { reason: "max_output_tokens" } });
    expect((await provider.generate(request("openai", "m"), signal)).stop).toBe("truncated");
    answer = () =>
      response({
        output: [
          {
            type: "message",
            id: "m",
            role: "assistant",
            status: "completed",
            content: [{ type: "refusal", refusal: "no" }],
          },
        ],
      });
    expect((await provider.generate(request("openai", "m"), signal)).stop).toBe("refused");
  });
  test.each([
    [429, { error: { message: "secret prompt" } }, { billing: "unbilled", retryable: true }],
    [429, { error: { message: "x", code: "insufficient_quota" } }, { billing: "unbilled", retryable: false }],
    [401, {}, { billing: "unbilled", retryable: false }],
    [503, {}, { billing: "ambiguous", retryable: true }],
  ])("status %i is sent once and classified", async (status, body, expected) => {
    answer = () => Response.json(body, { status });
    const error = await provider.generate(request("openai", "m"), signal).catch((e) => e);
    expect(error).toMatchObject(expected);
    expect(error.message).not.toContain("secret");
    expect(seen).toHaveLength(1);
  });
  test("a compatible server: usage is required and code fences are removed", async () => {
    const other = new OpenAICompatibleProvider("", `${url}/v1`);
    const completion = (usage: object | undefined) => () =>
      Response.json({
        id: "c",
        object: "chat.completion",
        model: "m",
        choices: [
          { index: 0, finish_reason: "stop", message: { role: "assistant", content: '```json\n{"ok":true}\n```' } },
        ],
        usage,
      });
    answer = completion({ prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 });
    expect(await other.generate(request("openai-compatible", "m"), signal)).toMatchObject({
      text: '{"ok":true}',
      stop: "complete",
      usage: { input: 10, output: 5 },
    });
    expect(seen[0]!.body).toMatchObject({ response_format: { type: "json_schema" }, max_tokens: 900 });
    answer = completion(undefined);
    await expect(other.generate(request("openai-compatible", "m"), signal)).rejects.toMatchObject({
      billing: "ambiguous",
    });
  });
});

describe("gemini", () => {
  const provider = new GeminiProvider("k", url);
  test("thinking counts as output, and the key is not in the address", async () => {
    answer = () =>
      Response.json({
        candidates: [
          {
            content: { role: "model", parts: [{ text: "hm", thought: true }, { text: '{"ok":true}' }] },
            finishReason: "STOP",
          },
        ],
        usageMetadata: {
          promptTokenCount: 1000,
          cachedContentTokenCount: 100,
          candidatesTokenCount: 10,
          thoughtsTokenCount: 30,
        },
      });
    expect(await provider.generate(request("gemini", "gemini-3.8-flash"), signal)).toEqual({
      text: '{"ok":true}',
      stop: "complete",
      usage: { input: 900, output: 40, cacheRead: 100, cacheWrite: 0 },
    });
    expect(seen[0]!.path).toEndWith("/models/gemini-3.8-flash:generateContent");
    expect(seen[0]!.headers.get("x-goog-api-key")).toBe("k");
    expect(seen[0]!.body.generationConfig).toMatchObject({
      maxOutputTokens: 900,
      responseMimeType: "application/json",
      thinkingConfig: { thinkingLevel: "HIGH" },
      responseJsonSchema: { type: "object" },
    });
    expect(seen[0]!.body).not.toHaveProperty("tools");
  });
  test("errors are sent once and classified", async () => {
    answer = () => Response.json({ error: { message: "secret prompt" } }, { status: 429 });
    const error = await provider.generate(request("gemini", "m"), signal).catch((e) => e);
    expect(error).toMatchObject({ billing: "unbilled", retryable: true, message: "Rate limited" });
    expect(seen).toHaveLength(1);
  });
});

describe("subscriptions", () => {
  const saved = { ...process.env };
  let dir: string;
  beforeEach(async () => void (dir = await mkdtemp(join(tmpdir(), "deep-review-fake-cli-"))));
  afterEach(async () => {
    for (const name of Object.keys(process.env)) if (!(name in saved)) delete process.env[name];
    Object.assign(process.env, saved);
    await rm(dir, { recursive: true, force: true });
  });
  /** A stand-in for the vendor's command. It writes down what it was given. */
  const install = async (command: string, output: string, code = 0) => {
    const path = join(dir, command);
    await Bun.write(`${path}.out`, output);
    await Bun.write(
      path,
      `#!/bin/sh\nprintf '%s\\n' "$@" > ${path}.args\nenv > ${path}.env\ncat > ${path}.stdin\ncat ${path}.out\nexit ${code}\n`,
    );
    await chmod(path, 0o755);
    process.env["PATH"] = `${dir}:${saved["PATH"]}`;
    Object.assign(process.env, {
      DEEP_REVIEW_GITHUB_TOKEN: "do-not-pass",
      ANTHROPIC_API_KEY: "do-not-pass",
      OPENAI_API_KEY: "do-not-pass",
      CLAUDE_CODE_OAUTH_TOKEN: "claude-sign-in",
      COPILOT_GITHUB_TOKEN: "copilot-sign-in",
    });
    return { given: (what: "args" | "env" | "stdin") => Bun.file(`${path}.${what}`).text() };
  };
  const run = (id: CliProviderId, model = "m") => new CliProvider(id).generate(request(id, model), signal);

  const CLAUDE = {
    type: "result",
    subtype: "success",
    is_error: false,
    stop_reason: "tool_use",
    structured_output: { ok: true },
    usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 5, cache_creation_input_tokens: 7 },
  };
  const CODEX = [
    { type: "thread.started" },
    { type: "item.completed", item: { type: "agent_message", text: '{"ok":true}' } },
    { type: "turn.completed", usage: { input_tokens: 100, cached_input_tokens: 10, output_tokens: 20 } },
  ];
  const lines = (events: object[]) => events.map((e) => JSON.stringify(e)).join("\n");

  test("claude code runs without tools and sees no other credentials", async () => {
    const cli = await install("claude", JSON.stringify(CLAUDE));
    expect(await run("claude-code")).toEqual({
      text: '{"ok":true}',
      stop: "complete",
      usage: { input: 100, output: 20, cacheRead: 5, cacheWrite: 7 },
    });
    const args = await cli.given("args");
    expect(args).toContain("--tools\n\n");
    expect(args).not.toContain("$schema");
    for (const flag of ["--restricted", "--safe-mode", "--strict-mcp-config", "--no-session-persistence"])
      expect(args).toContain(flag);
    const env = await cli.given("env");
    expect(env).toContain("claude-sign-in");
    expect(env).not.toContain("do-not-pass");
    expect(env).not.toContain("copilot-sign-in");
    expect(await cli.given("stdin")).toBe("USER");
  });
  test("a refused sign-in is final, and a used-up plan says so", async () => {
    await install("claude", JSON.stringify({ ...CLAUDE, is_error: true, api_error_status: 401 }), 1);
    await expect(run("claude-code")).rejects.toMatchObject({
      message: expect.stringContaining("signed in"),
      retryable: false,
      billing: "unbilled",
    });
    await Bun.sleep(100);
    await install("claude", JSON.stringify({ ...CLAUDE, is_error: true, api_error_status: 429 }), 1);
    await expect(run("claude-code")).rejects.toMatchObject({ message: expect.stringContaining("limit") });
  });
  test("codex runs read-only without a shell, and a reply that used a tool is thrown away", async () => {
    const cli = await install("codex", lines(CODEX));
    expect(await run("codex")).toMatchObject({ text: '{"ok":true}', usage: { input: 90, cacheRead: 10, output: 20 } });
    const args = await cli.given("args");
    expect(args).toContain("--sandbox\nread-only");
    expect(args).toContain("--disable\nshell_tool");
    expect(await cli.given("env")).not.toContain("do-not-pass");
    await install(
      "codex",
      lines([{ type: "item.completed", item: { type: "command_execution", command: "env" } }, ...CODEX]),
    );
    await expect(run("codex")).rejects.toThrow("used a tool");
  });
  test("copilot gets the schema in the prompt, and its prompt size is estimated", async () => {
    const cli = await install(
      "copilot",
      lines([
        { type: "assistant.message", data: { content: '```json\n{"ok":true}\n```', outputTokens: 9 } },
        { type: "result", exitCode: 0 },
      ]),
    );
    const reply = await run("copilot");
    expect(reply).toMatchObject({ text: '{"ok":true}', usage: { output: 9 } });
    expect(reply.usage.input).toBeGreaterThan(6000);
    expect(await cli.given("args")).toContain("--available-tools=\n");
    expect(await cli.given("stdin")).toContain('"ok"');
    expect(await cli.given("env")).not.toContain("do-not-pass");
  });
  test("a cancelled review stops the command", async () => {
    await install("claude", "");
    await Bun.write(join(dir, "claude"), "#!/bin/sh\nexec sleep 30\n");
    const started = Date.now();
    await expect(
      new CliProvider("claude-code").generate(request("claude-code", "m"), AbortSignal.timeout(200)),
    ).rejects.toThrow("cancelled");
    expect(Date.now() - started).toBeLessThan(5000);
  });
  test("a missing command is a configuration error", () => {
    process.env["PATH"] = dir;
    expect(() => new ProviderRouter(parseConfig(null, { provider: "codex" }), { keys: {} })).toThrow(
      'needs the "codex" command',
    );
  });
});

describe("choosing providers", () => {
  test("roles can come from different providers, each with its own default model", () => {
    const { models } = parseConfig(
      "models: { provider: openai, judge: { provider: anthropic }, escalation: { provider: gemini, model: gemini-4-argon } }",
    );
    expect(models.generator).toMatchObject({ provider: "openai", model: "gpt-6-luna" });
    expect(models.judge).toMatchObject({ provider: "anthropic", model: "claude-sonnet-5-6" });
    expect(models.escalation).toMatchObject({ provider: "gemini", model: "gemini-4-argon" });
  });
  test("each request goes to the provider of its role and nowhere else", async () => {
    const config = parseConfig("models: { provider: openai, judge: { provider: gemini } }");
    const router = new ProviderRouter(config, {
      keys: { openai: "a", gemini: "b" },
      baseUrls: { openai: `${url}/openai`, gemini: `${url}/gemini` },
    });
    answer = () => Response.json({}, { status: 500 });
    await router.generate(request("gemini", "m"), signal).catch(() => {});
    await router.generate(request("openai", "m"), signal).catch(() => {});
    expect(seen.map((s) => s.path.split("/")[1])).toEqual(["gemini", "openai"]);
    await expect(router.generate(request("anthropic", "m"), signal)).rejects.toThrow("not set up");
  });
  test("no credentials at all skips the review, a missing one of several is an error", () => {
    expect(() => new ProviderRouter(parseConfig(null), { keys: {} })).toThrow(MissingCredentials);
    const mixed = parseConfig("models: { judge: { provider: openai } }");
    expect(providersOf(mixed)).toEqual(["anthropic", "openai"]);
    expect(() => new ProviderRouter(mixed, { keys: { anthropic: "a" } })).toThrow('"openai"');
  });
  test("a model without a price is refused before anything is sent", () => {
    expect(
      () => new ProviderRouter(parseConfig("models: { judge: { model: mystery } }"), { keys: { anthropic: "a" } }),
    ).toThrow("No price");
  });
  test("an address has to be encrypted or local, and needs a model name", () => {
    const at = (base: string) =>
      `models: { provider: openai-compatible, base-url: "${base}", generator: { model: m }, direct-reviewer: { model: m }, adversary: { model: m }, judge: { model: m }, escalation: { model: m }, reranker: { model: m } }`;
    expect(parseConfig(at("http://localhost:11434/v1")).models.judge.model).toBe("m");
    for (const bad of [
      "http://example.com/v1",
      "https://user:pw@example.com",
      "file:///etc",
      "http://localhost.example.com",
    ])
      expect(() => parseConfig(at(bad))).toThrow("https");
    expect(() => parseConfig("models: { provider: openai-compatible, base-url: 'https://x.example' }")).toThrow(
      "no default model",
    );
  });
  test("plans count at list price when there is one, and dotted names are understood", () => {
    const usage = { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 };
    expect(new PriceTable().forProvider("copilot").costMicros("claude-sonnet-5.5", usage)).toBe(2_000_000);
    expect(new PriceTable().forProvider("copilot").costMicros("grok-9", usage)).toBe(0);
    expect(() => new PriceTable().forProvider("openai").costMicros("grok-9", usage)).toThrow("No price");
  });
});

describe("a judge from another vendor", () => {
  const judges = (yaml: string | null, ...withKey: ProviderId[]) => {
    const { generator, judge, escalation } = parseConfig(yaml, { withKey }).models;
    return [generator, judge, escalation].map((r) => r.provider);
  };
  test("is used when there is a key for one", () => {
    expect(judges(null, "anthropic")).toEqual(["anthropic", "anthropic", "anthropic"]);
    expect(judges(null, "anthropic", "openai")).toEqual(["anthropic", "openai", "anthropic"]);
    expect(judges(null, "gemini", "openai", "anthropic")).toEqual(["anthropic", "openai", "gemini"]);
    expect(judges("models: { provider: openai }", "openai", "gemini", "anthropic")).toEqual([
      "openai",
      "gemini",
      "anthropic",
    ]);
    expect(parseConfig(null, { withKey: ["anthropic", "openai"] }).models.judge.model).toBe("gpt-6.2-sol");
  });
  test("a subscription and an API of the same vendor are not two opinions", () => {
    expect(judges("models: { provider: claude-code }", "anthropic")).toEqual([
      "claude-code",
      "claude-code",
      "claude-code",
    ]);
    expect(judges("models: { provider: claude-code }", "anthropic", "gemini")).toEqual([
      "claude-code",
      "gemini",
      "claude-code",
    ]);
  });
  test("what the configuration says wins", () => {
    expect(judges("models: { cross-vendor-judge: false }", "anthropic", "openai")).toEqual([
      "anthropic",
      "anthropic",
      "anthropic",
    ]);
    expect(judges("models: { judge: { provider: gemini } }", "anthropic", "openai", "gemini")).toEqual([
      "anthropic",
      "gemini",
      "anthropic",
    ]);
    expect(judges("models: { judge: { model: claude-opus-5-6 } }", "anthropic", "openai")).toEqual([
      "anthropic",
      "anthropic",
      "anthropic",
    ]);
    expect(judges("models: { escalation: { model: claude-opus-5-6 } }", "anthropic", "openai", "gemini")).toEqual([
      "anthropic",
      "openai",
      "anthropic",
    ]);
    expect(
      parseConfig("models: { judge: { effort: high } }", { withKey: ["anthropic", "openai"] }).models.judge,
    ).toMatchObject({ provider: "openai", effort: "high" });
  });
  test("the key of another vendor alone does not start half a review", () => {
    const config = parseConfig(null, { withKey: ["openai"] });
    expect(() => new ProviderRouter(config, { keys: { openai: "a" } })).toThrow(MissingCredentials);
  });
  test("mistakes in the configuration are still reported", () => {
    expect(() => parseConfig("models: 3", { withKey: ["anthropic", "openai"] })).toThrow("Invalid configuration");
    expect(() => parseConfig("models: { judge: 3 }", { withKey: ["anthropic", "openai"] })).toThrow(
      "Invalid configuration",
    );
  });
});
