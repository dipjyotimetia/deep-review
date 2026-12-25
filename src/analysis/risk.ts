import type { Category } from "../contracts.ts";

interface RiskRule {
  factor: string;
  score: number;
  categories: Category[];
  /** What the pattern is tested against. "removed" catches safeguards that disappeared. */
  on: "path" | "added" | "removed" | "changed";
  pattern: RegExp;
  languages?: string[];
}

/** From this score a unit gets a direct review by the stronger model, whatever the cheap one says. */
export const HIGH_RISK = 60;

const RULES: RiskRule[] = [
  {
    factor: "authentication or authorisation",
    score: 70,
    categories: ["security"],
    on: "changed",
    pattern:
      /\b(auth(?!or(s|ed|ing)?\b)|permission|is_?admin|has_?role|can_?access|acl|rbac|jwt|session_?id|csrf|oauth)\w*/i,
  },
  {
    factor: "authentication or authorisation path",
    score: 60,
    categories: ["security"],
    on: "path",
    pattern: /(^|\/)(auth|authz|authn|iam|permissions?|security|login|session)(\/|\.|_)/i,
  },
  {
    factor: "cryptography or secrets",
    score: 70,
    categories: ["security"],
    on: "changed",
    pattern:
      /\b(encrypt|decrypt|hmac|cipher|aes|rsa|md5|sha1|private_?key|secret_?key|InsecureSkipVerify|rejectUnauthorized|verify\s*=\s*False)\b/i,
  },
  {
    factor: "money movement",
    score: 75,
    categories: ["correctness", "data-integrity"],
    on: "changed",
    pattern: /\b(charge|refund|payment|payout|invoice|ledger|balance|transfer|withdraw|debit|credit)\w*/i,
  },
  {
    factor: "idempotency or duplicate execution",
    score: 75,
    categories: ["reliability", "data-integrity"],
    on: "changed",
    pattern: /idempoten|dedup|exactly.?once|at.?least.?once/i,
  },
  {
    factor: "retry behaviour",
    score: 60,
    categories: ["reliability"],
    on: "changed",
    pattern: /\b(retry|retries|backoff|max_?attempts|RetryPolicy)\w*/i,
  },
  {
    factor: "lock or synchronisation removed",
    score: 80,
    categories: ["concurrency"],
    on: "removed",
    pattern: /\b(mutex|(un)?lock\(|rlock|synchronized|atomic|semaphore|with\s+\w*lock)\b|\.(R?Lock|R?Unlock)\(/i,
  },
  {
    factor: "concurrency",
    score: 60,
    categories: ["concurrency"],
    on: "added",
    pattern:
      /\bgo\s+func\b|\bgo\s+\w+[.(]|sync\.|\bmutex\b|\bchan\b|Promise\.(all|race|any)|asyncio\.|threading|tokio::spawn|Arc<|CompletableFuture|ExecutorService|SETNX|advisory_lock/i,
  },
  {
    factor: "error handling removed",
    score: 65,
    categories: ["reliability", "correctness"],
    on: "removed",
    pattern: /if\s+err\s*!=\s*nil|\bcatch\b|\bexcept\b|\.catch\(|\bfinally\b|\brollback\b|\bdefer\b|\?;$/i,
  },
  {
    factor: "validation or guard removed",
    score: 60,
    categories: ["correctness", "security"],
    on: "removed",
    pattern: /\bif\b.*\b(nil|null|undefined|None|empty|length|len\(|valid|<=?|>=?)|\bassert|\brequire\(|\bvalidate\w*/i,
  },
  {
    factor: "SQL or data access",
    score: 50,
    categories: ["data-integrity", "performance"],
    on: "changed",
    pattern: /\b(SELECT\s.+\sFROM|INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM|WHERE\s)\b/i,
  },
  {
    factor: "database migration",
    score: 80,
    categories: ["data-integrity", "reliability"],
    on: "changed",
    pattern: /\b(ALTER\s+TABLE|DROP\s+(TABLE|COLUMN|INDEX)|CREATE\s+(UNIQUE\s+)?INDEX|TRUNCATE)\b/i,
  },
  {
    factor: "transaction boundary",
    score: 65,
    categories: ["data-integrity"],
    on: "changed",
    pattern: /\b(begin_?tx|BeginTx|commit\(|rollback\(|transaction|@Transactional|isolation)\b/i,
  },
  {
    factor: "outbound call",
    score: 45,
    categories: ["reliability"],
    on: "added",
    pattern:
      /\bfetch\(|http\.(Get|Post|Do|NewRequest)|axios|requests\.(get|post|put|delete)|HttpClient|grpc\.(Dial|NewClient)/,
  },
  {
    factor: "injection surface",
    score: 70,
    categories: ["security"],
    on: "added",
    pattern:
      /\b(exec|eval|system|popen|spawn|execSync|innerHTML|dangerouslySetInnerHTML|shell\s*=\s*True|pickle\.loads|yaml\.load)\b/,
  },
  {
    factor: "request input",
    score: 60,
    categories: ["security"],
    on: "added",
    pattern:
      /\b(req|request|ctx)\.(query|params?|body|args|form|files|cookies|headers|GET|POST|FormValue|URL\.Query)\b|\bc\.(Param|Query|PostForm|Bind\w*|ShouldBind\w*)\(|\bparams\[/,
  },
  {
    factor: "endpoint",
    score: 60,
    categories: ["security"],
    on: "added",
    pattern:
      /\.(get|post|put|delete|patch|all|route|HandleFunc|Handle)\(\s*["'`]\/|@(Get|Post|Put|Delete|Patch|Request)Mapping/i,
  },
  {
    factor: "SQL built from strings",
    score: 70,
    categories: ["security", "data-integrity"],
    on: "added",
    pattern:
      /\b(SELECT\b.+\bFROM|INSERT\s+INTO|UPDATE\b.+\bSET|DELETE\s+FROM)\b.*(["'`]\s*[+%]|\$\{|#\{|\.format\()|\bf["'].*\b(SELECT|INSERT|UPDATE|DELETE)\b.*\{/i,
  },
  {
    factor: "contract definition",
    score: 65,
    categories: ["api-compatibility"],
    on: "changed",
    pattern: /./,
    languages: ["protobuf", "graphql"],
  },
  {
    factor: "public API or serialisation",
    score: 40,
    categories: ["api-compatibility"],
    on: "changed",
    pattern:
      /`json:"|@(Get|Post|Put|Delete|Patch|Request)Mapping|\b(app|router)\.(get|post|put|delete|patch)\(|JsonProperty|serde\(|openapi/i,
  },
  {
    factor: "infrastructure permissions",
    score: 75,
    categories: ["security"],
    on: "changed",
    pattern:
      /\b(iam_|aws_iam|google_\w*iam|Action"?\s*[:=]|cidr_blocks|0\.0\.0\.0\/0|privileged|hostNetwork|runAsUser|cluster-admin|allUsers)/i,
  },
  {
    factor: "infrastructure",
    score: 45,
    categories: ["reliability", "security"],
    on: "changed",
    pattern: /./,
    languages: ["terraform", "dockerfile"],
  },
  {
    factor: "workflow definition",
    score: 65,
    categories: ["security"],
    on: "path",
    pattern: /^\.github\/(workflows|actions)\//,
  },
  {
    factor: "settings of this review",
    score: 65,
    categories: ["security"],
    on: "path",
    pattern: /^\.github\/ai-review\.ya?ml$/,
  },
  {
    factor: "durable workflow code",
    score: 65,
    categories: ["reliability", "correctness"],
    on: "changed",
    pattern: /\bworkflow\.(ExecuteActivity|Go|Sleep|Now|SideEffect|GetVersion)|proxyActivities|temporal/i,
  },
  {
    factor: "message processing",
    score: 60,
    categories: ["reliability", "data-integrity"],
    on: "changed",
    pattern: /\b(kafka|consumer|producer|CommitMessages|commitSync|commit_offsets?|ack\(|nack\()\b/i,
  },
  {
    factor: "resource lifetime",
    score: 45,
    categories: ["reliability"],
    on: "removed",
    pattern: /\.(close|Close|release|dispose|cancel)\(|\bwith\s+open|\busing\b/,
  },
  {
    factor: "loop over data access",
    score: 40,
    categories: ["performance"],
    on: "added",
    pattern: /\bfor\b.*\b(range|of|in)\b/,
  },
  {
    factor: "test changed",
    score: 25,
    categories: ["test-regressions"],
    on: "removed",
    pattern: /\b(assert|expect|require\.\w+|t\.(Error|Fatal)|should)\b/,
  },
];

/**
 * Asked about every change to code. A missing permission check has no keyword to recognise it by, so the rules above
 * only add questions and never take one away.
 */
const ALWAYS: Category[] = ["correctness", "security", "reliability"];

const HASH = new Set(["python", "ruby", "shell", "yaml", "toml", "terraform", "dockerfile", "graphql", "php"]);
const SLASHES = new Set(
  "go typescript tsx javascript java rust c cpp csharp kotlin swift scala php protobuf terraform gomod".split(" "),
);
/** Comments that change what a compiler, a linter or a scanner does. */
const DIRECTIVE =
  /^\s*(#!|\/\/go:|\/\/ ?\+build)|@ts-|eslint-|biome-|nosec|noqa|nolint|nosonar|nosemgrep|type:\s*ignore|pragma|syntax=/i;

/**
 * Lines that no model has to read. "*p = 0" writes through a pointer and "#admin = true" sets a private field, so
 * what counts as a comment depends on the language. When in doubt it is code, because asking costs next to nothing.
 */
export function isComment(line: string, language: string): boolean {
  if (DIRECTIVE.test(line)) return false;
  if (/^\s*#(?!\[)/.test(line)) return HASH.has(language);
  if (/^\s*--(\s|$)/.test(line)) return language === "sql";
  if (/^\s*\/\//.test(line)) return SLASHES.has(language);
  if (!SLASHES.has(language) && language !== "sql" && language !== "css") return false;
  if (/^\s*\/\*/.test(line)) return !/\*\/\s*\S/.test(line);
  // The inside of a block comment: an end, a tag, or a sentence without any sign that code would need.
  return /^\s*\*(\/?\s*$|\s+@\w|\s+[\w'-]+[,.]?\s+[\w'-]+[^;=(){}[\]<>+&|]*$)/.test(line);
}

export function assessRisk(unit: {
  path: string;
  language: string;
  addedLines: string[];
  removedLines: string[];
  isTest: boolean;
}): {
  score: number;
  factors: string[];
  categories: Category[];
} {
  const added = unit.addedLines.filter((l) => l.trim() && !isComment(l, unit.language));
  const removed = unit.removedLines.filter((l) => l.trim() && !isComment(l, unit.language));
  if (added.length + removed.length === 0 || unit.language === "markdown")
    return { score: 0, factors: [], categories: [] };

  // A guard that was only moved or reindented is on both sides, and is not a removal.
  const kept = new Set(added.map((l) => l.trim()));
  const gone = removed.filter((l) => !kept.has(l.trim()));

  const matched = RULES.filter((rule) => {
    if (rule.languages && !rule.languages.includes(unit.language)) return false;
    if (rule.on === "path") return rule.pattern.test(unit.path);
    const lines = rule.on === "added" ? added : rule.on === "removed" ? gone : [...added, ...gone];
    return lines.some((l) => rule.pattern.test(l));
  });
  const scores = matched.map((r) => r.score).sort((a, b) => b - a);
  let score = Math.min(100, (scores[0] ?? 15) + 5 * Math.max(0, scores.length - 1));
  // Test code never runs in production. It still gets the cheap pass.
  if (unit.isTest) score = Math.min(score, 30);
  const categories = new Set<Category>([
    ...(unit.isTest ? ["correctness" as const] : ALWAYS),
    ...matched.flatMap((r) => r.categories),
  ]);
  if (unit.isTest) categories.add("test-regressions");
  return { score, factors: matched.map((r) => r.factor), categories: [...categories] };
}
