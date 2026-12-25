import type { Node } from "web-tree-sitter";
import type { LineRange } from "../contracts.ts";
import { parserFor } from "./languages.ts";

export interface SymbolDef {
  /** Unqualified name, as other code refers to it. */
  name: string;
  /** Qualified with the enclosing definitions, for example "Cart.total". */
  qualified: string;
  kind: string;
  range: LineRange;
}

const ANONYMOUS: ReadonlySet<string> = new Set(["arrow_function", "function_expression", "generator_function"]);
const PARSE_TIMEOUT_MS = 2000;
const MAX_NODES = 400_000;

/** Node types that define something, and the field that holds the name. */
const DEFINITIONS: Record<string, Record<string, string>> = {
  go: {
    function_declaration: "name",
    method_declaration: "name",
    type_spec: "name",
    const_spec: "name",
  },
  typescript: {
    function_declaration: "name",
    generator_function_declaration: "name",
    class_declaration: "name",
    abstract_class_declaration: "name",
    method_definition: "name",
    interface_declaration: "name",
    type_alias_declaration: "name",
    enum_declaration: "name",
    variable_declarator: "name",
    public_field_definition: "name",
  },
  javascript: {
    function_declaration: "name",
    generator_function_declaration: "name",
    class_declaration: "name",
    method_definition: "name",
    variable_declarator: "name",
    field_definition: "property",
  },
  python: { function_definition: "name", class_definition: "name" },
  rust: {
    function_item: "name",
    struct_item: "name",
    enum_item: "name",
    trait_item: "name",
    impl_item: "type",
    mod_item: "name",
    const_item: "name",
    static_item: "name",
  },
  java: {
    method_declaration: "name",
    constructor_declaration: "name",
    class_declaration: "name",
    interface_declaration: "name",
    enum_declaration: "name",
    record_declaration: "name",
  },
};
DEFINITIONS["tsx"] = DEFINITIONS["typescript"]!;

export async function extractSymbols(source: string, language: string): Promise<SymbolDef[]> {
  const parser = await parserFor(language);
  if (!parser) return blockSymbols(source, language);
  const deadline = Date.now() + PARSE_TIMEOUT_MS;
  const tree = parser.parse(source, null, { progressCallback: () => Date.now() > deadline });
  if (!tree) {
    // Cancelled part way. The parser has to forget it, or the next file would resume this one.
    parser.reset();
    return [];
  }
  try {
    return walk(tree.rootNode, DEFINITIONS[language]!);
  } finally {
    tree.delete();
  }
}

function walk(root: Node, definitions: Record<string, string>): SymbolDef[] {
  const out: SymbolDef[] = [];
  // An explicit stack: deeply nested hostile input must not overflow ours.
  const stack: { node: Node; prefix: string; local: boolean }[] = [{ node: root, prefix: "", local: false }];
  let visited = 0;
  while (stack.length > 0 && visited++ < MAX_NODES) {
    const { node, prefix, local } = stack.pop()!;
    let childPrefix = prefix;
    // A callback has local variables too, although nothing names it.
    let childLocal = local || ANONYMOUS.has(node.type);
    const field = definitions[node.type];
    if (field) {
      const isVariable = node.type === "variable_declarator" || node.type.endsWith("field_definition");
      const value = isVariable ? node.childForFieldName("value") : null;
      const isFunction = value !== null && /function|class/.test(value.type);
      // Variables inside a function are part of that function, unless they are functions themselves.
      if (!isVariable || isFunction || (!local && node.type === "variable_declarator")) {
        const name = node.childForFieldName(field)?.text;
        if (name && name.length < 200 && !name.includes("\n")) {
          const receiver = node.type === "method_declaration" ? goReceiver(node) : "";
          const qualified = [prefix || receiver, name].filter(Boolean).join(".");
          const extent = isVariable && node.parent ? node.parent : node;
          out.push({
            name,
            qualified,
            kind: node.type,
            range: { start: extent.startPosition.row + 1, end: extent.endPosition.row + 1 },
          });
          childPrefix = qualified;
          childLocal = childLocal || isFunction || /function|method|constructor/.test(node.type);
        }
      }
    }
    for (let i = node.namedChildCount - 1; i >= 0; i--) {
      const child = node.namedChild(i);
      if (child) stack.push({ node: child, prefix: childPrefix, local: childLocal });
    }
  }
  return out;
}

function goReceiver(node: Node): string {
  const receiver = node.childForFieldName("receiver")?.text ?? "";
  return /([\p{L}_][\p{L}\p{N}_]*)(?:\[[^\]]*\])?\s*\)$/u.exec(receiver)?.[1] ?? "";
}

/** Headers of brace-delimited blocks, for languages without a bundled grammar. */
const BLOCK_HEADERS: Record<string, RegExp> = {
  protobuf: /^\s*(message|enum|service|rpc)\s+(\w+)/,
  terraform: /^\s*(resource|data|module|variable|output|provider)\s+"([^"]+)"(?:\s+"([^"]+)")?/,
  csharp: /^\s*(?:[\w<>[\],?]+\s+)*(class|interface|struct|enum|record)\s+(\w+)/,
  kotlin: /^\s*(?:\w+\s+)*(class|interface|object|fun)\s+(?:<[^>]+>\s*)?(?:\w+\.)?(\w+)/,
  swift: /^\s*(?:\w+\s+)*(class|struct|enum|protocol|func|extension)\s+(\w+)/,
  scala: /^\s*(?:\w+\s+)*(class|object|trait|def)\s+(\w+)/,
  php: /^\s*(?:\w+\s+)*(class|interface|trait|function)\s+(\w+)/,
  graphql: /^\s*(type|input|enum|interface)\s+(\w+)/,
};

function blockSymbols(source: string, language: string): SymbolDef[] {
  const header = BLOCK_HEADERS[language];
  if (!header) return [];
  const out: SymbolDef[] = [];
  const open: { def: SymbolDef; depth: number }[] = [];
  let depth = 0;
  source.split("\n").forEach((line, i) => {
    const m = header.exec(line);
    if (m) {
      const name = m[3] ? `${m[2]}.${m[3]}` : m[2]!;
      const parent = open.at(-1)?.def.qualified;
      const def = {
        name,
        qualified: parent ? `${parent}.${name}` : name,
        kind: m[1]!,
        range: { start: i + 1, end: i + 1 },
      };
      out.push(def);
      if (line.includes("{")) open.push({ def, depth });
    }
    // Braces inside strings and comments can throw this off. It only affects how much context is shown.
    for (const ch of line) {
      if (ch === "{") depth++;
      else if (ch === "}") {
        depth--;
        while (open.length > 0 && depth <= open.at(-1)!.depth) open.pop()!.def.range.end = i + 1;
      }
    }
  });
  return out;
}

export function enclosing(symbols: SymbolDef[], line: number): SymbolDef | null {
  let best: SymbolDef | null = null;
  for (const s of symbols) {
    if (line < s.range.start || line > s.range.end) continue;
    if (!best || s.range.end - s.range.start <= best.range.end - best.range.start) best = s;
  }
  return best;
}
