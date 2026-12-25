import { afterEach, expect, spyOn, test } from "bun:test";
import { join } from "node:path";
import { parse } from "yaml";
import { parseConfig } from "../src/config/load.ts";
import { flag, inputVariable, logLine, logUntrusted, maskHeaders, maskToken, safeLog } from "../src/runner.ts";
import { otlpTarget } from "../src/telemetry/otlp.ts";
import { Telemetry } from "../src/telemetry/telemetry.ts";

afterEach(() => {
  delete process.env["DEEP_REVIEW_DRY_RUN"];
  delete process.env["RUNNER_DEBUG"];
});

function printed(run: () => void): string {
  let out = "";
  const write = spyOn(process.stdout, "write").mockImplementation((text) => {
    out += String(text);
    return true;
  });
  try {
    run();
  } finally {
    write.mockRestore();
  }
  return out;
}

test("every input of the actions reaches the code under the name it is read by", async () => {
  for (const path of ["action.yml", "confirm/action.yml", "reproduce/action.yml"]) {
    const action = parse(await Bun.file(join(import.meta.dir, "..", path)).text());
    const step = action.runs.steps.at(-1);
    const expected = Object.keys(action.inputs).map((name) => [inputVariable(name), `\${{ inputs.${name} }}`]);
    expect(step.env).toEqual(Object.fromEntries(expected));
    for (const [name, output] of Object.entries<any>(action.outputs))
      expect(output.value).toBe(`\${{ steps.${step.id}.outputs.${name} }}`);
  }
});

test("a switch that is neither true nor false is refused", () => {
  expect(flag("dry-run")).toBe(false);
  process.env["DEEP_REVIEW_DRY_RUN"] = "True";
  expect(flag("dry-run")).toBe(true);
  process.env["DEEP_REVIEW_DRY_RUN"] = "yes";
  expect(() => flag("dry-run")).toThrow("dry-run must be true or false");
});

test("secrets are masked in every form they are sent in", () => {
  const encoded = Buffer.from("x-access-token:gh-token").toString("base64");
  expect(printed(() => maskToken("gh-token"))).toContain(`::add-mask::${encoded}`);
  const target = otlpTarget({
    OTEL_EXPORTER_OTLP_ENDPOINT: "http://localhost",
    OTEL_EXPORTER_OTLP_HEADERS: "authorization=Bearer%20abcdefghij,x-tenant=1,x-odd=100%",
  })!;
  expect(target.headers["x-odd"]).toBe("100%");
  const masks = printed(() => maskHeaders(target.headers))
    .trim()
    .split("\n");
  expect(masks).toEqual(["::add-mask::Bearer abcdefghij", "::add-mask::abcdefghij"]);
});

test("a log line cannot carry a command or a credential", () => {
  const telemetry = new Telemetry("debug", logLine);
  const reason = `x\n::error::forged ##[error]forged ghp_${"a".repeat(36)}`;
  const line = printed(() => telemetry.log("info", "failed", { reason }));
  expect(line.trim().split("\n")).toHaveLength(1);
  expect(line).toStartWith("{");
  expect(line).not.toContain("##[");
  expect(line).not.toContain("ghp_");
  expect(safeLog("a\u202Eb")).not.toContain("\u202E");
});

test("commands in the output of a generated test are switched off", () => {
  const lines = printed(() => logUntrusted("::error::forged"))
    .trim()
    .split("\n");
  const word = lines[0]!.replace("::stop-commands::", "");
  expect(word).toMatch(/^[0-9a-f-]{36}$/);
  expect(lines).toEqual([`::stop-commands::${word}`, "::error::forged", `::${word}::`]);
});

test("log levels become the runner's own", () => {
  expect(printed(() => logLine("a", "warn"))).toBe("::warning::a\n");
  expect(printed(() => logLine("a", "error"))).toBe("::error::a\n");
  expect(printed(() => logLine("a", "debug"))).toBe("a\n");
  process.env["RUNNER_DEBUG"] = "1";
  expect(printed(() => logLine("a", "debug"))).toBe("::debug::a\n");
});

test("the parser prints no warnings that quote the configuration", () => {
  const warned = spyOn(process, "emitWarning").mockImplementation(() => {});
  try {
    expect(() => parseConfig("? [some, text]\n: 1\n")).toThrow("Invalid configuration");
    expect(warned).not.toHaveBeenCalled();
  } finally {
    warned.mockRestore();
  }
});

test("an error in the configuration is located without quoting the file", () => {
  let message = "";
  try {
    parseConfig('version: 1\npassword: "hunter2\nreview: [');
  } catch (error) {
    message = (error as Error).message;
  }
  expect(message).toMatch(/^Invalid YAML: .+ at line \d+, column \d+$/);
  expect(message).not.toContain("review");
});
