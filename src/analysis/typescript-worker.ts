import { posix } from "node:path";
import ts from "typescript6";
import { libs } from "./ts-libs.ts" with { type: "macro" };
import type { TypedMatch, WorkerReply, WorkerRequest } from "./typed.ts";

/**
 * Type checks changed files in a process of its own, because a pull request can contain types that take forever
 * to check. It has no environment variables, runs nothing from the repository, and asks its parent for files,
 * which come from git objects. Packages are not installed, so whatever they export has the type `any`, and the
 * rules stay silent about it.
 */
const LIBS: Record<string, string> = libs();
const LIB_DIR = "/lib";
const ROOT = "/repo/";
const MAX_FILES = 500;

const send = (message: WorkerReply) => process.send!(message);
let onFiles: (files: Record<string, string>) => void;
process.on("message", (message: WorkerRequest) => {
  if (message.type === "files") onFiles(message.files);
  else void check(message).then((matches) => send({ type: "result", matches }));
});

async function check({ targets, paths, configs }: Extract<WorkerRequest, { type: "check" }>): Promise<TypedMatch[]> {
  const tree = new Set(paths);
  const texts = new Map(Object.entries(configs));
  const local = (name: string): string => (name.startsWith(ROOT) ? name.slice(ROOT.length) : "");
  const dirs = new Set<string>([""]);
  for (const p of paths) for (let d = posix.dirname(p); d !== "." && !dirs.has(d); d = posix.dirname(d)) dirs.add(d);
  const host = {
    fileExists: (name: string) => tree.has(local(name)),
    readFile: (name: string) => texts.get(local(name)),
    directoryExists: (name: string) => dirs.has(local(`${name}/`).replace(/\/$/, "")),
  };

  const out: TypedMatch[] = [];
  // Files under different configurations are different programs.
  const groups = Map.groupBy(Object.keys(targets), (path) => {
    for (let d = posix.dirname(path); ; d = posix.dirname(d)) {
      const config = posix.join(d, "tsconfig.json");
      if (tree.has(config)) return config;
      if (d === ".") return "";
    }
  });
  for (const [config, roots] of groups) {
    const options = readOptions(config, host);
    // Follow imports first, so that the compiler, which cannot wait, finds every file already there.
    let wanted = roots;
    const seen = new Set(roots);
    while (wanted.length > 0) {
      const missing = wanted.filter((p) => !texts.has(p));
      if (missing.length > 0) {
        const { promise, resolve } = Promise.withResolvers<Record<string, string>>();
        onFiles = resolve;
        send({ type: "read", paths: missing });
        for (const [path, text] of Object.entries(await promise)) texts.set(path, text);
      }
      const next: string[] = [];
      for (const path of wanted) {
        const info = ts.preProcessFile(texts.get(path) ?? "", true, true);
        for (const { fileName } of [...info.importedFiles, ...info.referencedFiles]) {
          const found = local(
            ts.resolveModuleName(fileName, ROOT + path, options, host).resolvedModule?.resolvedFileName ?? "",
          );
          if (!found || seen.has(found) || seen.size >= MAX_FILES) continue;
          seen.add(found);
          next.push(found);
        }
      }
      wanted = next;
    }
    const program = ts.createProgram({
      rootNames: roots.map((p) => ROOT + p),
      options,
      host: {
        ...host,
        getSourceFile: (name, target) => {
          const text = name.startsWith(`${LIB_DIR}/`) ? LIBS[posix.basename(name)] : host.readFile(name);
          return text === undefined ? undefined : ts.createSourceFile(name, text, target, true);
        },
        getDefaultLibFileName: (o) => `${LIB_DIR}/${ts.getDefaultLibFileName(o)}`,
        getDefaultLibLocation: () => LIB_DIR,
        writeFile: () => {},
        getCurrentDirectory: () => ROOT,
        getCanonicalFileName: (name) => name,
        useCaseSensitiveFileNames: () => true,
        getNewLine: () => "\n",
      },
    });
    const checker = program.getTypeChecker();
    for (const path of roots) {
      const file = program.getSourceFile(ROOT + path);
      if (file) out.push(...inspect(file, path, new Set(targets[path]), checker));
    }
  }
  return out;
}

function readOptions(config: string, host: Pick<ts.ParseConfigHost, "fileExists" | "readFile">): ts.CompilerOptions {
  let options: ts.CompilerOptions = {
    strict: true,
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
  };
  if (config) {
    const parsed: { config?: unknown } = ts.parseConfigFileTextToJson(config, host.readFile(ROOT + config) ?? "{}");
    // Only the compiler options matter. Which files belong to the project is decided by the change.
    options = ts.parseJsonConfigFileContent(
      parsed.config ?? {},
      { ...host, useCaseSensitiveFileNames: true, readDirectory: () => [] },
      posix.dirname(ROOT + config),
    ).options;
  }
  return {
    ...options,
    noEmit: true,
    allowJs: true,
    skipLibCheck: true,
    types: [],
    allowImportingTsExtensions: true,
    incremental: false,
    composite: false,
  };
}

function inspect(file: ts.SourceFile, path: string, lines: ReadonlySet<number>, checker: ts.TypeChecker): TypedMatch[] {
  const out: TypedMatch[] = [];
  const lineOf = (node: ts.Node) => file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1;
  const report = (rule: TypedMatch["rule"], line: number, names: string[] = []) => {
    if (lines.has(line)) out.push({ rule, path, line, names });
  };
  const parts = (type: ts.Type): ts.Type[] => (type.isUnion() ? type.types : [type]);
  const isPromise = (type: ts.Type): boolean => {
    if (type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.Never)) return false;
    const then = type.getProperty("then");
    return then !== undefined && checker.getTypeOfSymbol(then).getCallSignatures().length > 0;
  };
  /** Every possible value is a promise. With `undefined` in the union, testing the value makes sense. */
  const alwaysPromise = (node: ts.Expression): boolean => parts(checker.getTypeAtLocation(node)).every(isPromise);

  const condition = (node: ts.Expression): void => {
    if (ts.isParenthesizedExpression(node)) return condition(node.expression);
    if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.ExclamationToken)
      return condition(node.operand);
    if (
      ts.isBinaryExpression(node) &&
      (node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
        node.operatorToken.kind === ts.SyntaxKind.BarBarToken)
    ) {
      condition(node.left);
      return condition(node.right);
    }
    if (alwaysPromise(node)) report("typescript/promise-condition", lineOf(node));
  };

  /** Follows `a().then(b)` down to whether a rejection has somewhere to go. */
  const handled = (node: ts.Expression): boolean => {
    if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return false;
    const method = node.expression.name.text;
    if (method === "catch") return node.arguments.length > 0;
    if (method === "then") return node.arguments.length > 1;
    return method === "finally" && handled(node.expression.expression);
  };

  const visit = (node: ts.Node): void => {
    if (ts.isExpressionStatement(node)) {
      const e = node.expression;
      const makesPromise = ts.isCallExpression(e) || ts.isNewExpression(e);
      if (makesPromise && parts(checker.getTypeAtLocation(e)).some(isPromise) && !handled(e))
        report("typescript/floating-promise", lineOf(e));
    } else if (ts.isIfStatement(node) || ts.isWhileStatement(node) || ts.isDoStatement(node))
      condition(node.expression);
    else if (ts.isConditionalExpression(node)) condition(node.condition);
    else if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "forEach"
    ) {
      const callback = node.arguments[0];
      const isList = parts(checker.getTypeAtLocation(node.expression.expression)).every(
        (t) => checker.isArrayType(t) || checker.isTupleType(t),
      );
      const signature = callback && checker.getTypeAtLocation(callback).getCallSignatures()[0];
      if (isList && signature && isPromise(signature.getReturnType()))
        report("typescript/async-foreach", lineOf(node.expression.name));
    } else if (ts.isSwitchStatement(node)) missingCases(node);
    ts.forEachChild(node, visit);
  };

  const missingCases = (node: ts.SwitchStatement): void => {
    const clauses = node.caseBlock.clauses;
    if (clauses.some(ts.isDefaultClause)) return;
    const all = parts(checker.getTypeAtLocation(node.expression));
    if (
      all.length < 2 ||
      !all.every((t) => t.flags & (ts.TypeFlags.StringLiteral | ts.TypeFlags.NumberLiteral | ts.TypeFlags.EnumLiteral))
    )
      return;
    const covered = new Set(
      clauses.flatMap((c) =>
        ts.isCaseClause(c) ? [checker.typeToString(checker.getTypeAtLocation(c.expression))] : [],
      ),
    );
    const missing = all.map((t) => checker.typeToString(t)).filter((name) => !covered.has(name));
    if (missing.length === 0) return;
    // Anchored to a changed line, which is the switch itself or one of its cases.
    const line = [node, ...clauses].map(lineOf).find((l) => lines.has(l));
    if (line !== undefined)
      report(
        "typescript/missing-case",
        line,
        missing.slice(0, 5).map((name) => name.slice(0, 60)),
      );
  };

  visit(file);
  return out;
}
