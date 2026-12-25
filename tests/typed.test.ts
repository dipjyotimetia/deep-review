import { afterEach, expect, test } from "bun:test";
import { parseConfig } from "../src/config/load.ts";
import { ScriptedProvider } from "../src/evals/scripted.ts";
import { GitRepo } from "../src/git/repo.ts";
import { runPipeline } from "../src/orchestrator/pipeline.ts";
import { Telemetry } from "../src/telemetry/telemetry.ts";
import { TestRepo, type Files } from "./helpers.ts";

let repo: TestRepo;
afterEach(() => repo.dispose());

async function matches(head: Files, base: Files = {}): Promise<string[]> {
  repo = await TestRepo.create({ "README.md": "x\n", ...base });
  const baseSha = await repo.git("rev-parse", "HEAD");
  const headSha = await repo.commit(head);
  const signal = new AbortController().signal;
  const telemetry = new Telemetry("error");
  const result = await runPipeline({
    snapshot: {
      repositoryId: 0,
      repository: "t",
      pullRequest: 0,
      baseSha,
      headSha,
      mergeBaseSha: baseSha,
      configDigest: "",
      policyVersion: "",
    },
    repo: await GitRepo.local(repo.path, signal),
    config: parseConfig(null),
    rulesText: "",
    provider: new ScriptedProvider([]),
    telemetry,
    signal,
    pullRequest: { title: "", body: "" },
  });
  expect(telemetry.counters["review_type_analysis_failures_total"]).toBeUndefined();
  return result.records
    .filter((r) => r.origin.startsWith("typescript/"))
    .map((r) => `${r.origin.slice(11)} ${r.path}:${r.line}`)
    .sort();
}

const STORE = `export async function save(id: string): Promise<boolean> {
  return id.length > 0;
}
export const read = (id: string): string => id;
export type State = "open" | "closed" | "held";
`;

test("types from other files decide, through path aliases as well", async () => {
  const main = `import { save, read, type State } from "@/store";
import { track } from "some-package";

export async function run(ids: string[], state: State) {
  save("a");
  if (save("b")) return 1;
  read("c");
  track("d");
  ids.forEach(save);
  switch (state) {
    case "open":
      return 2;
  }
  return 3;
}
`;
  expect(
    await matches({
      "app/store.ts": STORE,
      "app/main.ts": main,
      "tsconfig.json": `{ // comment\n "compilerOptions": { "strict": true, "paths": { "@/*": ["./app/*"] } } }`,
    }),
  ).toEqual([
    "async-foreach app/main.ts:9",
    "floating-promise app/main.ts:5",
    "missing-case app/main.ts:10",
    "promise-condition app/main.ts:6",
  ]);
});

test("handled, awaited and optional promises are fine", async () => {
  const main = `import { save, type State } from "./store.js";

export async function run(state: State, pending?: Promise<boolean>) {
  await save("a");
  void save("b");
  save("c").catch(console.error);
  save("d").then(console.log, console.error).finally(() => {});
  if (pending) await pending;
  if (await save("e")) return 1;
  for (const id of ["f"]) await save(id);
  switch (state) {
    case "open":
      return 2;
    default:
      return 3;
  }
}
`;
  expect(await matches({ "store.ts": STORE, "main.ts": main })).toEqual([]);
});

test("only changed lines are reported", async () => {
  const old = `import { save } from "./store";\nexport function run() {\n  save("a");\n  return 1;\n}\n`;
  expect(
    await matches({ "main.ts": old.replace("return 1", "return 2") }, { "store.ts": STORE, "main.ts": old }),
  ).toEqual([]);
});

test("a type that is expensive to check does not hold up the review", async () => {
  const bomb = `type Grow<T extends unknown[], N extends number> = T["length"] extends N ? T : Grow<[...T, ...T, 1], N>;\nexport const x: Grow<[1], 999999> = [];\nexport async function f() {}\nf();\n`;
  expect(await matches({ "bomb.ts": bomb })).toEqual(["floating-promise bomb.ts:4"]);
}, 40_000);
