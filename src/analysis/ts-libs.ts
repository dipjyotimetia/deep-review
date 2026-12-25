import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** Bun macro: the type declarations of the JavaScript runtime are written into the bundle at build time. */
export function libs(): Record<string, string> {
  const dir = dirname(Bun.resolveSync("typescript6", import.meta.dir));
  const names = readdirSync(dir)
    .filter((n) => /^lib\..*\.d\.ts$/.test(n) && !n.includes("webworker") && !n.includes("scripthost"))
    .sort();
  return Object.fromEntries(names.map((n) => [n, readFileSync(join(dir, n), "utf8")]));
}
