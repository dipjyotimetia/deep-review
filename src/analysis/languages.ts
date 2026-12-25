import { isAbsolute, join } from "node:path";
import { Language, Parser } from "web-tree-sitter";
import runtimeWasm from "web-tree-sitter/web-tree-sitter.wasm" with { type: "file" };
import goWasm from "tree-sitter-go/tree-sitter-go.wasm" with { type: "file" };
import javaWasm from "tree-sitter-java/tree-sitter-java.wasm" with { type: "file" };
import javascriptWasm from "tree-sitter-javascript/tree-sitter-javascript.wasm" with { type: "file" };
import pythonWasm from "tree-sitter-python/tree-sitter-python.wasm" with { type: "file" };
import rustWasm from "tree-sitter-rust/tree-sitter-rust.wasm" with { type: "file" };
import tsxWasm from "tree-sitter-typescript/tree-sitter-tsx.wasm" with { type: "file" };
import typescriptWasm from "tree-sitter-typescript/tree-sitter-typescript.wasm" with { type: "file" };

const GRAMMARS: Record<string, string> = {
  go: goWasm,
  java: javaWasm,
  javascript: javascriptWasm,
  python: pythonWasm,
  rust: rustWasm,
  tsx: tsxWasm,
  typescript: typescriptWasm,
};

const EXTENSIONS: Record<string, string> = {
  go: "go",
  java: "java",
  js: "javascript",
  jsx: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  ts: "typescript",
  mts: "typescript",
  cts: "typescript",
  tsx: "tsx",
  py: "python",
  rs: "rust",
  sql: "sql",
  tf: "terraform",
  proto: "protobuf",
  kt: "kotlin",
  cs: "csharp",
  rb: "ruby",
  php: "php",
  swift: "swift",
  scala: "scala",
  c: "c",
  h: "c",
  cc: "cpp",
  cpp: "cpp",
  hpp: "cpp",
  sh: "shell",
  yml: "yaml",
  yaml: "yaml",
  json: "json",
  toml: "toml",
  md: "markdown",
  graphql: "graphql",
};

export function languageOf(path: string): string {
  const name = path.slice(path.lastIndexOf("/") + 1);
  if (name === "Dockerfile" || name.startsWith("Dockerfile.")) return "dockerfile";
  if (name === "go.mod") return "gomod";
  const dot = name.lastIndexOf(".");
  return (dot > 0 && EXTENSIONS[name.slice(dot + 1).toLowerCase()]) || "text";
}

export const hasGrammar = (language: string): boolean => language in GRAMMARS;

/** Test files answer different questions from production code, for retrieval and for risk. */
export const isTestPath = (path: string): boolean =>
  /(^|\/)(tests?|__tests__|spec|testdata|e2e)\//i.test(path) ||
  /(_test\.(go|py)|\.(test|spec)\.[cm]?[jt]sx?|(^|\/)test_[^/]+\.py|Tests?\.(java|kt|cs))$/.test(path);

// A bundled asset import is relative to the bundle. In development it is already absolute.
const assetPath = (p: string): string => (isAbsolute(p) ? p : join(import.meta.dir, p));

let runtime: Promise<void> | null = null;
const parsers = new Map<string, Promise<Parser>>();

export function parserFor(language: string): Promise<Parser> | null {
  const grammar = GRAMMARS[language];
  if (!grammar) return null;
  let parser = parsers.get(language);
  if (!parser) {
    parser = (async () => {
      runtime ??= Parser.init({ locateFile: () => assetPath(runtimeWasm) });
      await runtime;
      const loaded = new Parser();
      loaded.setLanguage(await Language.load(assetPath(grammar)));
      return loaded;
    })();
    parsers.set(language, parser);
  }
  return parser;
}
