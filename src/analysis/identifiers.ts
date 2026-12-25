const KEYWORDS = new Set(
  `abstract and any as assert async await bool boolean break byte case catch chan char class const continue crate
  def default defer del delete do double elif else enum err error except export extends false final finally float float64
  fn for from func function global go goto if impl implements import in int int32 int64 interface is lambda len let long
  loop make map match message mod module move mut namespace new nil None not null number object of or override package
  pass private protected pub public raise range readonly ref require return select self Self short static str string
  String struct super switch synchronized template this throw throws trait true True False try type typeof uint uint32 uint64
  undefined union unknown unsafe use using val var void volatile when where while with yield`.split(/\s+/),
);

/** Drops string literals and trailing line comments, so prose does not turn into identifiers. */
const stripProse = (line: string): string =>
  line
    .replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'/g, '""')
    .replace(/(^|\s)(\/\/|#|--).*$/, "$1")
    .replace(/^\s*\*.*$/, "");

export function identifiers(lines: string[]): string[] {
  const counts = new Map<string, number>();
  for (const line of lines) {
    for (const [word] of stripProse(line).matchAll(/[\p{L}_$][\p{L}\p{N}_$]*/gu)) {
      if (word.length > 2 && !KEYWORDS.has(word)) counts.set(word, (counts.get(word) ?? 0) + 1);
    }
  }
  return [...counts.keys()];
}

/** Terms for lexical ranking: whole identifiers plus their camelCase and snake_case parts. */
export function terms(text: string): string[] {
  const out: string[] = [];
  for (const [word] of text.matchAll(/[\p{L}_$][\p{L}\p{N}_$]*/gu)) {
    if (KEYWORDS.has(word)) continue;
    const lower = word.toLowerCase();
    out.push(lower);
    const parts = word.split(/_|(?<=[a-z0-9])(?=[A-Z])/).filter((p) => p.length > 2);
    if (parts.length > 1) for (const p of parts) out.push(p.toLowerCase());
  }
  return out;
}
