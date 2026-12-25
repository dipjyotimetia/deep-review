import type { Candidate, Category, ChangeUnit, Evidence, Severity } from "../contracts.ts";
import type { EvidenceBundle } from "../retrieval/retriever.ts";
import { credentialIn } from "../security/credentials.ts";
import { isTestPath } from "./languages.ts";

/** What a rule says about every match. */
export interface RuleText {
  category: Category;
  severity: Severity;
  proof?: boolean;
  title: string;
  claim: string;
  trigger: string;
  impact: string;
  fix: string;
}

interface LineRule extends RuleText {
  id: string;
  languages: string[] | "any";
  path?: RegExp;
  pattern: RegExp;
  /** The rule does not fire when this matches anywhere in the unit's added lines. */
  unless?: RegExp;
  /** The same, but only for the matching line and, when the statement goes on there, the next. Text elsewhere cannot turn the rule off. */
  unlessNear?: RegExp;
}

const JS = ["typescript", "tsx", "javascript"];
const WORKFLOW = /^\.github\/(workflows|actions)\/.*\.ya?ml$/;
const MIGRATION = /migrat|(^|\/)db\//i;

/**
 * Syntax-only rules over added lines. A match is a hypothesis like any other and goes to the judge,
 * except where `proof` marks a match that cannot be a false positive.
 */
const LINE_RULES: LineRule[] = [
  {
    id: "generic/merge-conflict",
    languages: "any",
    pattern: /^(<{7} \S|>{7} \S)/,
    category: "correctness",
    severity: "high",
    proof: true,
    title: "Unresolved merge conflict marker",
    claim: "The change commits a merge conflict marker.",
    trigger: "The file is compiled, parsed or served.",
    impact: "The file is not valid in its language.",
    fix: "Resolve the conflict and remove the markers.",
  },
  {
    id: "generic/hidden-direction",
    languages: [...JS, "go", "python", "rust", "java", "kotlin", "csharp", "ruby", "php", "swift", "scala", "c", "cpp"],
    // The controls that reorder text on screen: https://trojansource.codes
    pattern: /[\u202A-\u202E\u2066-\u2069]/,
    category: "security",
    severity: "high",
    proof: true,
    title: "Invisible characters change how this line is displayed",
    claim:
      "The line holds invisible characters that reorder text, so what a person sees is not what the compiler reads.",
    trigger: "Somebody reviews the line on a screen.",
    impact: "Code can hide in what looks like a comment or a string.",
    fix: "Remove the characters, or write them as escapes if the text needs them.",
  },
  {
    id: "go/tls-skip-verify",
    languages: ["go"],
    pattern: /InsecureSkipVerify:\s*true/,
    category: "security",
    severity: "high",
    title: "TLS certificate verification disabled",
    claim: "The client accepts any server certificate.",
    trigger: "An attacker is on the network path.",
    impact: "Traffic can be read or changed in transit.",
    fix: "Remove InsecureSkipVerify, or trust a specific CA with RootCAs.",
  },
  {
    id: "go/default-client-timeout",
    languages: ["go"],
    pattern: /\bhttp\.(Get|Post|PostForm|Head)\(/,
    category: "reliability",
    severity: "medium",
    title: "HTTP call without a timeout",
    claim: "The call uses http.DefaultClient, which has no timeout.",
    trigger: "The remote server accepts the connection and never answers.",
    impact: "The goroutine blocks forever.",
    fix: "Use an http.Client with Timeout set, or a request that carries a context deadline.",
  },
  {
    id: "js/async-foreach",
    languages: JS,
    pattern: /\.forEach\(\s*async\b/,
    category: "correctness",
    severity: "medium",
    title: "forEach does not wait for async callbacks",
    claim: "Array.prototype.forEach ignores the promises that the async callback returns.",
    trigger: "Any callback awaits something.",
    impact: "Code after the loop runs before the work is done, and rejections are unhandled.",
    fix: "Use for...of with await, or await Promise.all over map.",
  },
  {
    id: "js/tls-skip-verify",
    languages: JS,
    pattern: /rejectUnauthorized:\s*false/,
    category: "security",
    severity: "high",
    title: "TLS certificate verification disabled",
    claim: "The client accepts any server certificate.",
    trigger: "An attacker is on the network path.",
    impact: "Traffic can be read or changed in transit.",
    fix: "Remove rejectUnauthorized: false, or set ca to the expected certificate.",
  },
  {
    id: "python/tls-skip-verify",
    languages: ["python"],
    pattern: /\bverify\s*=\s*False\b/,
    category: "security",
    severity: "high",
    title: "TLS certificate verification disabled",
    claim: "The request accepts any server certificate.",
    trigger: "An attacker is on the network path.",
    impact: "Traffic can be read or changed in transit.",
    fix: "Remove verify=False, or pass the path of the expected CA bundle.",
  },
  {
    id: "python/unsafe-yaml",
    languages: ["python"],
    pattern: /\byaml\.load\((?!.*(SafeLoader|CSafeLoader))/,
    category: "security",
    severity: "high",
    title: "Unsafe YAML loading",
    claim: "yaml.load without a safe loader can construct arbitrary Python objects.",
    trigger: "The YAML comes from an untrusted source.",
    impact: "Loading the document can run code.",
    fix: "Use yaml.safe_load.",
  },
  {
    id: "python/shell-true",
    languages: ["python"],
    pattern: /\bsubprocess\.\w+\(.*shell\s*=\s*True/,
    category: "security",
    severity: "high",
    title: "Command built for a shell",
    claim: "The command is interpreted by a shell.",
    trigger: "Part of the command comes from outside the program.",
    impact: "Shell metacharacters in the input run as commands.",
    fix: "Pass an argument list and drop shell=True.",
  },
  {
    id: "python/mutable-default",
    languages: ["python"],
    pattern: /\bdef\s+\w+\(.*=\s*(\[\]|\{\})/,
    category: "correctness",
    severity: "medium",
    title: "Mutable default argument",
    claim: "The default value is created once and shared by every call.",
    trigger: "The function changes the argument and is called again without it.",
    impact: "State leaks from one call to the next.",
    fix: "Default to None and create the value inside the function.",
  },
  {
    id: "sql/index-blocks-writes",
    languages: ["sql"],
    path: MIGRATION,
    pattern: /\bCREATE\s+(UNIQUE\s+)?INDEX\s+(?!CONCURRENTLY)/i,
    unless: /\bCREATE\s+TABLE\b/i,
    category: "reliability",
    severity: "medium",
    title: "Index creation blocks writes",
    claim: "In PostgreSQL, CREATE INDEX without CONCURRENTLY blocks writes to the table until it finishes.",
    trigger: "The table is large and in use when the migration runs.",
    impact: "Writes queue up for the duration of the build.",
    fix: "Use CREATE INDEX CONCURRENTLY, outside a transaction.",
  },
  {
    id: "sql/not-null-without-default",
    languages: ["sql"],
    path: MIGRATION,
    pattern: /\bADD\s+(COLUMN\s+)?(?!CONSTRAINT)\S+\s+\w+[^,;]*\bNOT\s+NULL\b(?![^,;]*\bDEFAULT\b)/i,
    unlessNear: /\bDEFAULT\b|\bGENERATED\b/i,
    category: "data-integrity",
    severity: "high",
    title: "NOT NULL column added without a default",
    claim: "Existing rows have no value for the new NOT NULL column.",
    trigger: "The table already has rows.",
    impact: "The migration fails.",
    fix: "Add a default, or add the column as nullable, backfill it, then set NOT NULL.",
  },
  {
    id: "sql/unbounded-write",
    languages: ["sql"],
    pattern: /^\s*(DELETE\s+FROM\s+\S+|UPDATE\s+\S+\s+SET\s+[^;]+)\s*;\s*$/i,
    unlessNear: /\bWHERE\b/i,
    category: "data-integrity",
    severity: "high",
    title: "Write affects every row",
    claim: "The statement has no WHERE clause.",
    trigger: "The statement runs.",
    impact: "Every row in the table is changed or deleted.",
    fix: "Add the intended WHERE clause.",
  },
  {
    id: "terraform/open-ingress",
    languages: ["terraform"],
    pattern: /cidr_blocks\s*=\s*\[[^\]]*"0\.0\.0\.0\/0"/,
    category: "security",
    severity: "high",
    title: "Network rule open to the internet",
    claim: "The rule matches every IPv4 address.",
    trigger: "The rule is an ingress rule for a service that is not meant to be public.",
    impact: "Anyone can reach the port.",
    fix: "Limit cidr_blocks to the networks that need access.",
  },
  {
    id: "terraform/iam-wildcard",
    languages: ["terraform"],
    pattern: /\b[Aa]ctions?"?\s*[:=]\s*\[?\s*"\*"/,
    category: "security",
    severity: "high",
    title: "IAM policy allows every action",
    claim: "The statement grants the wildcard action.",
    trigger: "The principal is compromised or misused.",
    impact: "It can do anything in the scope of the resource.",
    fix: "List the actions that are needed.",
  },
  {
    id: "kubernetes/privileged",
    languages: ["yaml"],
    pattern: /^\s*privileged:\s*true\b/,
    category: "security",
    severity: "high",
    title: "Privileged container",
    claim: "The container runs with every host capability.",
    trigger: "The workload is compromised.",
    impact: "The attacker controls the node.",
    fix: "Remove privileged, and add only the capabilities that are needed.",
  },
  {
    id: "actions/script-injection",
    languages: ["yaml"],
    path: WORKFLOW,
    pattern:
      /^\s*(-\s*)?(run:.*|[^:#]*)\$\{\{\s*github\.(event\.(issue|pull_request|comment|review|discussion|head_commit)\.(title|body|message|head\.ref|head\.label)|head_ref)\s*\}\}/,
    category: "security",
    severity: "critical",
    title: "Untrusted input expanded in a workflow script",
    claim: "The expression is replaced with text the author of the event controls before the shell parses the script.",
    trigger: "Someone opens an issue or pull request with shell syntax in that field.",
    impact: "Their commands run with the job's token and secrets.",
    fix: "Pass the value through env and use it as a quoted shell variable.",
  },
  {
    id: "actions/write-all",
    languages: ["yaml"],
    path: WORKFLOW,
    pattern: /^\s*permissions:\s*write-all\b/,
    category: "security",
    severity: "medium",
    title: "Workflow token can write everything",
    claim: "The job token gets every write permission.",
    trigger: "Any step or action in the job is compromised.",
    impact: "It can change code, releases and packages.",
    fix: "List only the permissions that the job needs.",
  },
];

/** Models are shown "[REDACTED]" in its place, so without this rule nobody would say that a key was committed. */
const credential = (kinds: string[], proof: boolean): RuleText => ({
  category: "security",
  severity: proof ? "critical" : "high",
  proof,
  title: "Credential committed to the repository",
  claim: `The change adds what has the format of ${kinds.join(" and ")} in plain text.`,
  trigger: "Anyone can read the repository or its history.",
  impact: "The credential has to be treated as compromised, also after the line is deleted.",
  fix: "Revoke it, issue a new one, and load that from a secret store.",
});

type StaticFinding = Omit<Candidate, "id">;

export const hypothesis = (
  origin: string,
  rule: RuleText,
  unit: ChangeUnit,
  evidence: Evidence,
  line: string,
): StaticFinding => ({
  origin,
  deterministicProof: rule.proof ?? false,
  unitId: unit.id,
  category: rule.category,
  severity: rule.severity,
  title: rule.title,
  claim: rule.claim,
  triggerCondition: rule.trigger,
  impact: rule.impact,
  rootCause: rule.claim,
  remediation: rule.fix,
  anchorEvidenceId: evidence.id,
  anchorQuote: line,
  evidenceIds: [evidence.id],
  symbols: [],
  assumptions: [],
});

const statement = (line: string, next = ""): string => (/;\s*$/.test(line) ? line : `${line}\n${next}`);

export function analyseUnit(unit: ChangeUnit, bundle: EvidenceBundle): StaticFinding[] {
  const out: StaticFinding[] = [];
  const added = unit.addedLines.join("\n");
  const removed = new Set(unit.removedLines.map((l) => l.trim()));
  const isNew = (line: string) => !removed.has(line.trim());
  const evidenceFor = (line: string) =>
    bundle.change.find((e) => e.revision === "head" && e.content.split("\n").includes(line));
  const keys = unit.addedLines.flatMap((line, i) => {
    const label = isNew(line) ? credentialIn(line, unit.addedLines[i + 1]) : null;
    // Test data is full of keys that open nothing. A judge has to look at the place.
    // Google's keys for browsers are public on purpose, and look like the others.
    return label ? [{ line, label, proof: !isTestPath(unit.path) && !label.includes("Google") }] : [];
  });
  // One comment for all of them, at the worst, so that a harmless one cannot stand in front of the others.
  const worst = keys.find((k) => k.proof) ?? keys[0];
  const place = worst && evidenceFor(worst.line);
  if (place) {
    const lines = Map.groupBy(keys, (k) => k.label);
    const kinds = [...lines].map(([label, all]) => (all.length > 1 ? `${label} (${all.length} times)` : label));
    out.push(hypothesis("generic/credential", credential(kinds, worst.proof), unit, place, worst.line));
  }
  for (const rule of LINE_RULES) {
    if (rule.languages !== "any" && !rule.languages.includes(unit.language)) continue;
    if (rule.path && !rule.path.test(unit.path)) continue;
    if (rule.unless?.test(added)) continue;
    // Moved or reindented lines were already there.
    const line = unit.addedLines.find(
      (l, i) => rule.pattern.test(l) && isNew(l) && !rule.unlessNear?.test(statement(l, unit.addedLines[i + 1])),
    );
    const evidence = line === undefined ? undefined : evidenceFor(line);
    if (line === undefined || !evidence) continue;
    out.push(hypothesis(rule.id, rule, unit, evidence, line));
  }
  if (unit.language === "protobuf") out.push(...protobufBreaks(unit, bundle));
  return out;
}

const FIELD =
  /^\s*(?:(repeated|optional|required)\s+)?((?:map<[^>]+>)|[\w.]+)\s+(\w+)\s*=\s*(\d+)\s*(?:\[[^\]]*\])?\s*;/;

/** Compares a message with its own previous version, which is proof of a wire break rather than a guess. */
function protobufBreaks(unit: ChangeUnit, bundle: EvidenceBundle): StaticFinding[] {
  if (unit.symbolKind !== "message") return [];
  const head = bundle.change.find((e) => e.revision === "head");
  const base = bundle.change.find((e) => e.revision === "base");
  if (!head || !base) return [];
  const parse = (source: string) => {
    const fields = new Map<string, { type: string; tag: string; line: string }>();
    let depth = 0;
    for (const line of source.split("\n")) {
      const m = FIELD.exec(line);
      // Nested messages have their own numbering, and their own unit.
      if (m && depth === 1)
        fields.set(m[3]!, { type: `${m[1] === "repeated" ? "repeated " : ""}${m[2]}`, tag: m[4]!, line });
      depth += (line.match(/\{/g)?.length ?? 0) - (line.match(/\}/g)?.length ?? 0);
    }
    return fields;
  };
  const before = parse(base.content);
  const added = new Set(unit.addedLines);
  const out: StaticFinding[] = [];
  for (const [name, now] of parse(head.content)) {
    const was = before.get(name);
    if (!was || !added.has(now.line) || was.tag === now.tag) continue;
    out.push({
      origin: "protobuf/field-number-changed",
      deterministicProof: true,
      unitId: unit.id,
      category: "api-compatibility",
      severity: "high",
      title: `Field number of ${name} changed`,
      claim: `The field ${name} moved from number ${was.tag} to ${now.tag}. Protobuf identifies fields by number on the wire.`,
      triggerCondition: "A reader or stored message uses the previous schema.",
      impact: "The field is lost or decoded as a different field.",
      rootCause: `The number of ${name} changed from ${was.tag} to ${now.tag}.`,
      remediation: `Keep number ${was.tag} for ${name}, and give new fields unused numbers.`,
      anchorEvidenceId: head.id,
      anchorQuote: now.line,
      evidenceIds: [head.id, base.id],
      symbols: [],
      assumptions: [],
    });
  }
  return out;
}
