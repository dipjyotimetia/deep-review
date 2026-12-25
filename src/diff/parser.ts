export interface DiffLine {
  type: "add" | "del" | "context";
  oldLine: number | null;
  newLine: number | null;
  text: string;
}

export interface Hunk {
  oldStart: number;
  newStart: number;
  lines: DiffLine[];
}

export interface FileDiff {
  oldPath: string;
  newPath: string;
  status: "added" | "modified" | "deleted" | "renamed";
  binary: boolean;
  /** Only the permissions or the type of the file changed, or also those. */
  modeChanged: boolean;
  hunks: Hunk[];
}

const HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

/** Git wraps paths with special characters in quotes and C escapes. */
function unquote(path: string): string {
  if (!path.startsWith('"')) return path;
  const bytes: number[] = [];
  const body = path.slice(1, path.lastIndexOf('"'));
  const simple: Record<string, number> = { n: 10, t: 9, r: 13, a: 7, b: 8, f: 12, v: 11, '"': 34, "\\": 92 };
  for (let i = 0; i < body.length; i++) {
    if (body[i] !== "\\") {
      bytes.push(...Buffer.from(body[i]!));
      continue;
    }
    const octal = /^[0-7]{3}/.exec(body.slice(i + 1));
    if (octal) {
      bytes.push(Number.parseInt(octal[0], 8));
      i += 3;
    } else {
      bytes.push(simple[body[++i]!] ?? 63);
    }
  }
  return Buffer.from(bytes).toString("utf8");
}

const stripPrefix = (raw: string): string => unquote(raw.replace(/\t$/, "")).replace(/^[ab]\//, "");

export function parseDiff(text: string): FileDiff[] {
  const files: FileDiff[] = [];
  const lines = text.split("\n");
  let file: FileDiff | null = null;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.startsWith("diff --git ")) {
      // For most files the paths are repeated below. This is the only source for mode-only and binary changes.
      const m = /^diff --git (?:"?a\/(.+?)"?) (?:"?b\/(.+?)"?)$/.exec(line);
      file = {
        oldPath: m?.[1] ?? "",
        newPath: m?.[2] ?? "",
        status: "modified",
        binary: false,
        modeChanged: false,
        hunks: [],
      };
      files.push(file);
      continue;
    }
    if (!file) continue;
    if (line.startsWith("new mode ")) file.modeChanged = true;
    else if (line.startsWith("new file mode")) file.status = "added";
    else if (line.startsWith("deleted file mode")) file.status = "deleted";
    else if (line.startsWith("rename from ")) {
      file.status = "renamed";
      file.oldPath = unquote(line.slice(12));
    } else if (line.startsWith("rename to ")) file.newPath = unquote(line.slice(10));
    else if (line.startsWith("Binary files ")) file.binary = true;
    else if (line.startsWith("--- ") && line !== "--- /dev/null") file.oldPath = stripPrefix(line.slice(4));
    else if (line.startsWith("+++ ") && line !== "+++ /dev/null") file.newPath = stripPrefix(line.slice(4));
    else {
      const m = HUNK.exec(line);
      if (!m) continue;
      let oldLine = Number(m[1]);
      let newLine = Number(m[3]);
      let oldLeft = m[2] === undefined ? 1 : Number(m[2]);
      let newLeft = m[4] === undefined ? 1 : Number(m[4]);
      const hunk: Hunk = { oldStart: oldLine, newStart: newLine, lines: [] };
      // Counting lines, rather than looking at prefixes, keeps source such as "--- x" from ending the hunk.
      while ((oldLeft > 0 || newLeft > 0) && i + 1 < lines.length) {
        const body = lines[++i]!;
        const mark = body[0];
        const content = body.slice(1);
        if (mark === "+") {
          hunk.lines.push({ type: "add", oldLine: null, newLine: newLine++, text: content });
          newLeft--;
        } else if (mark === "-") {
          hunk.lines.push({ type: "del", oldLine: oldLine++, newLine: null, text: content });
          oldLeft--;
        } else if (mark === " " || mark === undefined) {
          hunk.lines.push({ type: "context", oldLine: oldLine++, newLine: newLine++, text: content });
          oldLeft--;
          newLeft--;
        }
      }
      file.hunks.push(hunk);
    }
  }
  return files;
}
