import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

export class GitError extends Error {}

export interface TreeEntry {
  path: string;
  oid: string;
  size: number;
}

export interface GrepHit {
  path: string;
  line: number;
}

const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";
const SHA = /^[0-9a-f]{40}([0-9a-f]{24})?$/;
export const MAX_FILE_BYTES = 512 * 1024;
/** What git says when the remote answered and does not have the commit. Anything else may work a moment later. */
const GONE = /not our ref|unadvertised object|couldn't find remote ref|no such remote ref/i;
const FETCH_ATTEMPTS = 3;
const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;

/** The credential as git sends it. The runner has to mask this form too. */
export const basicCredential = (token: string): string => Buffer.from(`x-access-token:${token}`).toString("base64");

/**
 * Reads source as git objects and never checks it out, so nothing in a pull request
 * can reach the filesystem, run a hook, or escape through a symlink.
 */
export class GitRepo {
  private readonly trees = new Map<string, Promise<Map<string, TreeEntry>>>();
  private readonly files = new Map<string, Promise<string | null>>();

  private constructor(
    private readonly dir: string,
    private readonly temporary: boolean,
    private readonly authHeader: string | null,
    private readonly signal?: AbortSignal,
  ) {}

  static async local(dir: string, signal?: AbortSignal): Promise<GitRepo> {
    const repo = new GitRepo(dir, false, null, signal);
    await repo.run(["rev-parse", "--git-dir"]);
    return repo;
  }

  /** Bare, shallow and temporary. Holds only the trees the review needs. */
  static async fetchCommits(
    remote: string,
    shas: string[],
    token: string | null,
    signal?: AbortSignal,
  ): Promise<GitRepo> {
    for (const sha of shas)
      if (!SHA.test(sha)) throw new GitError("Refusing to fetch something that is not a commit SHA");
    const dir = await mkdtemp(join(tmpdir(), "deep-review-"));
    const auth = token ? `AUTHORIZATION: basic ${basicCredential(token)}` : null;
    const repo = new GitRepo(dir, true, auth, signal);
    try {
      await repo.run(["init", "--bare", "--quiet", "."]);
      await repo.run(["remote", "add", "origin", remote]);
      await repo.run(["fetch", "--quiet", "--depth=1", "--no-tags", "origin", ...new Set(shas)]);
      return repo;
    } catch (error) {
      await repo.dispose();
      throw error;
    }
  }

  /**
   * Best effort: a force-pushed commit may no longer exist on the remote. A dropped connection is tried again,
   * because taking it for a missing commit makes the next review pay for everything once more.
   */
  async tryFetch(sha: string): Promise<boolean> {
    if (!SHA.test(sha)) return false;
    if (await this.has(sha)) return true;
    if (!this.temporary) return false;
    for (let attempt = 1; ; attempt++) {
      try {
        await this.run(["fetch", "--quiet", "--depth=1", "--no-tags", "origin", sha]);
        return true;
      } catch (error) {
        if (attempt >= FETCH_ATTEMPTS || this.signal?.aborted || GONE.test((error as Error).message)) return false;
        await Bun.sleep(500 * 2 ** attempt);
      }
    }
  }

  async dispose(): Promise<void> {
    if (this.temporary) await rm(this.dir, { recursive: true, force: true });
  }

  async has(sha: string): Promise<boolean> {
    try {
      await this.run(["cat-file", "-e", `${sha}^{commit}`]);
      return true;
    } catch {
      return false;
    }
  }

  async resolve(rev: string): Promise<string> {
    if (rev.startsWith("-")) throw new GitError(`Not a revision: ${rev}`);
    return (await this.run(["rev-parse", "--verify", "--end-of-options", `${rev}^{commit}`])).trim();
  }

  async mergeBase(a: string, b: string): Promise<string> {
    return (await this.run(["merge-base", a, b])).trim();
  }

  diff(from: string, to: string): Promise<string> {
    return this.run([
      "diff",
      "--no-color",
      "--no-ext-diff",
      "--no-textconv",
      "--find-renames",
      "--unified=3",
      from,
      to,
      "--",
    ]);
  }

  /** Regular files only. Symlinks and submodules are left out. */
  tree(sha: string): Promise<Map<string, TreeEntry>> {
    let pending = this.trees.get(sha);
    if (!pending) {
      pending = this.run(["ls-tree", "-r", "-z", "--long", "--full-tree", sha]).then((out) => {
        const entries = new Map<string, TreeEntry>();
        for (const record of out.split("\0")) {
          const m = /^(\d+) blob ([0-9a-f]+) +(\d+)\t([\s\S]+)$/.exec(record);
          if (m && m[1] !== "120000") entries.set(m[4]!, { path: m[4]!, oid: m[2]!, size: Number(m[3]) });
        }
        return entries;
      });
      this.trees.set(sha, pending);
    }
    return pending;
  }

  /** Null when the path is missing, a link, binary, or too large to analyse. */
  read(sha: string, path: string): Promise<string | null> {
    const key = `${sha}:${path}`;
    let pending = this.files.get(key);
    if (!pending) {
      pending = this.tree(sha).then(async (tree) => {
        const entry = tree.get(path);
        if (!entry || entry.size > MAX_FILE_BYTES) return null;
        const text = await this.run(["cat-file", "blob", entry.oid]);
        return text.includes("\0") ? null : text;
      });
      this.files.set(key, pending);
    }
    return pending;
  }

  /** Loads many files with one git process. `read` then answers from memory. */
  async preload(sha: string, paths: Iterable<string>): Promise<void> {
    const tree = await this.tree(sha);
    const wanted = [...new Set(paths)].flatMap((path) => {
      const entry = tree.get(path);
      return entry && entry.size <= MAX_FILE_BYTES && !this.files.has(`${sha}:${path}`) ? [entry] : [];
    });
    // Batches stay well under the output limit.
    for (let i = 0; i < wanted.length;) {
      const batch: TreeEntry[] = [];
      for (let bytes = 0; i < wanted.length && bytes + wanted[i]!.size < MAX_OUTPUT_BYTES / 4; i++) {
        batch.push(wanted[i]!);
        bytes += wanted[i]!.size + 100;
      }
      const out = await this.runBytes(["cat-file", "--batch"], [0], batch.map((e) => `${e.oid}\n`).join(""));
      let at = 0;
      for (const entry of batch) {
        // "<oid> blob <size>\n<content>\n"
        const start = out.indexOf(10, at) + 1;
        const text = out.toString("utf8", start, start + entry.size);
        at = start + entry.size + 1;
        this.files.set(`${sha}:${entry.path}`, Promise.resolve(text.includes("\0") ? null : text));
      }
    }
  }

  /** Writes a commit's files to an empty directory. Only for the sandbox: the review itself never needs this. */
  async exportTree(sha: string, dir: string): Promise<void> {
    if (!SHA.test(sha) || !this.temporary) throw new GitError("Only a fetched commit can be exported");
    await this.run(["read-tree", sha]);
    await this.run([`--work-tree=${dir}`, "checkout-index", "--all", "--force", `--prefix=${dir}/`]);
  }

  /** Whole-word, literal search for any of the given identifiers. */
  async grep(sha: string, words: string[], maxPerFile = 20): Promise<GrepHit[]> {
    const safe = words.filter((w) => /^[\p{L}_$][\p{L}\p{N}_$]*$/u.test(w));
    if (safe.length === 0) return [];
    return this.search(sha, ["-w", ...safe.flatMap((w) => ["-e", w])], maxPerFile);
  }

  /** Literal search for a piece of text in every file, for example the name of a setting. */
  async grepText(sha: string, text: string, maxPerFile = 5): Promise<GrepHit[]> {
    if (!/^[^\0\r\n]{3,100}$/.test(text)) return [];
    return this.search(sha, ["-e", text], maxPerFile);
  }

  private async search(sha: string, what: string[], maxPerFile: number): Promise<GrepHit[]> {
    const args = ["grep", "-n", "-z", "-I", "-F", "--full-name", `--max-count=${maxPerFile}`, ...what];
    const out = await this.run([...args, sha, "--"], [0, 1]);
    const hits: GrepHit[] = [];
    // With -z each record is "<sha>:<path>\0<line>\0<text>\n".
    const record = new RegExp(`(?:^|\\n)${sha}:([^\\0]+)\\0(\\d+)\\0`, "g");
    for (const m of out.matchAll(record)) hits.push({ path: m[1]!, line: Number(m[2]) });
    return hits;
  }

  private async run(args: string[], okCodes: number[] = [0]): Promise<string> {
    return (await this.runBytes(args, okCodes)).toString("utf8");
  }

  private async runBytes(args: string[], okCodes: number[], input?: string): Promise<Buffer> {
    const settings: [string, string][] = [
      ["core.quotePath", "false"],
      ["core.hooksPath", "/dev/null"],
      ["protocol.ext.allow", "never"],
    ];
    if (this.authHeader && args[0] === "fetch") settings.push(["http.extraHeader", this.authHeader]);
    const env: Record<string, string> = {
      PATH: process.env["PATH"] ?? "",
      HOME: process.env["HOME"] ?? "/",
      LC_ALL: "C.UTF-8",
      GIT_TERMINAL_PROMPT: "0",
      GIT_OPTIONAL_LOCKS: "0",
      // Otherwise a .gitattributes in the PR could mark files as binary and hide them from the diff.
      GIT_ATTR_SOURCE: EMPTY_TREE,
      GIT_CONFIG_COUNT: String(settings.length),
    };
    for (const name of [
      "HTTPS_PROXY",
      "https_proxy",
      "HTTP_PROXY",
      "http_proxy",
      "NO_PROXY",
      "no_proxy",
      "SSL_CERT_FILE",
      "GIT_SSL_CAINFO",
    ]) {
      const value = process.env[name];
      if (value) env[name] = value;
    }
    // Passed through the environment so that the token never shows up in a process list.
    settings.forEach(([key, value], i) => {
      env[`GIT_CONFIG_KEY_${i}`] = key;
      env[`GIT_CONFIG_VALUE_${i}`] = value;
    });

    const proc = Bun.spawn(["git", ...args], {
      cwd: this.dir,
      env,
      stdin: input === undefined ? "ignore" : Buffer.from(input),
      stdout: "pipe",
      stderr: "pipe",
      maxBuffer: MAX_OUTPUT_BYTES,
      ...(this.signal ? { signal: this.signal } : {}),
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).arrayBuffer(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (!okCodes.includes(code)) {
      throw new GitError(
        `git ${args[0]} failed (${code}): ${stderr.trim().slice(0, 500) || "output limit or cancellation"}`,
      );
    }
    return Buffer.from(stdout);
  }
}
