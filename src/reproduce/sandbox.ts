import { chmod, lstat, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, posix } from "node:path";
import type { GitRepo } from "../git/repo.ts";
import { planDigest, type Plan, type Results, type RunOutcome } from "./contracts.ts";

export type Log = (text: string) => void;
const MAX_LOG = 20_000;

/**
 * Runs generated tests against code from the pull request. The container gets no network, no credentials, no
 * writable files outside its own memory and no privileges. A container still shares the host's kernel, so this
 * belongs on a throwaway machine that holds nothing of value.
 */
export async function runPlan(plan: Plan, repo: GitRepo, signal: AbortSignal, log: Log): Promise<Results> {
  const pull = Bun.spawn(["docker", "pull", "--quiet", plan.image], { stdout: "ignore", stderr: "pipe", signal });
  const problem = await new Response(pull.stderr).text();
  if ((await pull.exited) !== 0) throw new Error(`The image could not be pulled: ${problem.trim().slice(0, 300)}`);

  const results: Results["results"] = [];
  for (const test of plan.tests) {
    const outcome = { fingerprint: test.fingerprint, base: [] as RunOutcome[], head: [] as RunOutcome[] };
    results.push(outcome);
    // Once each, then again if it looks like a reproduction.
    for (let round = 0; round < 2; round++) {
      outcome.base.push(await runOnce(plan, test, "base", repo, signal, log));
      if (outcome.base.at(-1) !== "passed") break;
      outcome.head.push(await runOnce(plan, test, "head", repo, signal, log));
      if (outcome.head.at(-1) !== "failed") break;
    }
  }
  return { version: 1, plan: planDigest(plan), results };
}

async function runOnce(
  plan: Plan,
  test: Plan["tests"][number],
  revision: "base" | "head",
  repo: GitRepo,
  signal: AbortSignal,
  log: Log,
): Promise<RunOutcome> {
  const dir = await mkdtemp(join(tmpdir(), "deep-review-sandbox-"));
  const name = `deep-review-${crypto.randomUUID()}`;
  const label = `${test.path} on ${revision}`;
  try {
    await repo.exportTree(revision === "base" ? plan.baseSha : plan.headSha, dir);
    if (!(await placeTest(dir, test.path, test.content))) {
      log(`${label}: the path is already taken\n`);
      return "error";
    }
    // The container's user is not the owner.
    await chmod(dir, 0o755);
    const timeout = AbortSignal.timeout(plan.timeoutSeconds * 1000);
    const proc = Bun.spawn(
      ["docker", ...sandboxArgs(plan, dir, name), ...plan.command.map((a) => a.replaceAll("{test}", test.path))],
      {
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        signal: AbortSignal.any([signal, timeout]),
        killSignal: "SIGKILL",
      },
    );
    const [stdout, stderr, code] = await Promise.all([head(proc.stdout), head(proc.stderr), proc.exited]);
    log(`${label}: ${timeout.aborted ? "timed out" : `exit code ${code}`}\n${stdout}${stderr}\n`);
    if (signal.aborted) throw new Error("Cancelled");
    if (timeout.aborted) return "error";
    // 125 to 127 mean that the command did not start. From 128 on a signal ended it, for example for lack of memory.
    return code === 0 ? "passed" : code !== null && code < 125 ? "failed" : "error";
  } finally {
    // Killing the client does not stop the container.
    await Bun.spawn(["docker", "rm", "--force", name], { stdout: "ignore", stderr: "ignore" }).exited;
    await rm(dir, { recursive: true, force: true });
  }
}

export const sandboxArgs = (plan: Plan, dir: string, name: string): string[] => [
  "run",
  ...["--name", name],
  "--rm",
  ...["--pull", "never"],
  ...["--network", "none"],
  "--read-only",
  ...["--tmpfs", "/tmp:rw,nosuid,nodev,size=256m,mode=1777"],
  ...["--cap-drop", "ALL"],
  ...["--security-opt", "no-new-privileges"],
  ...["--user", "65534:65534"],
  ...["--pids-limit", "256"],
  ...["--cpus", "2"],
  ...["--memory", `${plan.memoryMb}m`],
  ...["--memory-swap", `${plan.memoryMb}m`],
  ...["--log-driver", "none"],
  ...["--mount", `type=bind,source=${dir},target=/work,readonly`],
  ...["--workdir", "/work"],
  ...["--env", "HOME=/tmp"],
  ...["--env", "CI=true"],
  // Only the configured command runs, whatever the image would start by itself.
  ...["--entrypoint", ""],
  plan.image,
];

/** The tree comes from the pull request. A directory in it can be a link to somewhere else on this machine. */
async function placeTest(dir: string, path: string, content: string): Promise<boolean> {
  let at = dir;
  for (const part of posix.dirname(path).split("/")) {
    if (part === ".") break;
    at = join(at, part);
    const info = await lstat(at).catch(() => null);
    if (!info) await mkdir(at);
    else if (!info.isDirectory()) return false;
  }
  try {
    await writeFile(join(dir, path), content, { flag: "wx" });
    return true;
  } catch {
    return false;
  }
}

/** Reads everything, so that the process never blocks, but keeps only the start. */
async function head(stream: ReadableStream<Uint8Array>): Promise<string> {
  const decoder = new TextDecoder();
  let out = "";
  for await (const chunk of stream) if (out.length < MAX_LOG) out += decoder.decode(chunk, { stream: true });
  return out.slice(0, MAX_LOG);
}
