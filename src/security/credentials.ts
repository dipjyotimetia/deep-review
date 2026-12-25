/** Formats that a vendor gave its keys so that scanners can recognise them. Nothing else looks like this by accident. */
const ISSUED: [label: string, pattern: RegExp][] = [
  ["a private key", /-----BEGIN (?:RSA |EC |OPENSSH |DSA |PGP |ENCRYPTED )?PRIVATE KEY(?: BLOCK)?-----/],
  ["an Anthropic key", /\bsk-ant-[\w-]{20,}/],
  ["an OpenAI key", /\bsk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]{20,}/],
  ["an AWS access key", /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/],
  ["a GitHub token", /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{30,})\b/],
  ["a Slack token", /\bxox[abprs]-[A-Za-z0-9-]{20,}|\bhooks\.slack\.com\/services\/[\w/]{20,}/],
  ["a live Stripe key", /\b[rs]k_live_[A-Za-z0-9]{16,}/],
  ["an npm token", /\bnpm_[A-Za-z0-9]{36}\b/],
  ["a GitLab token", /\bglpat-[\w-]{20,}/],
  ["a Google API key", /\bAIza[0-9A-Za-z_-]{35}\b/],
];

const PLACEHOLDER = /example|dummy|fake|sample|placeholder|redacted|changeme|your[-_]?|x{6}|0{8}|1234567/i;
/** A key is random. "a1a1a1a1" was typed by a person. */
const MIN_DIFFERENT_CHARACTERS = 8;

/** Enough of a key's own characters to tell it from code that only looks for the first line of one. */
const KEY_MATERIAL = /^(?:\\r)?(?:\\n)*\s*["'`+]*\s*(?:[A-Za-z0-9+/=]{24,}|Proc-Type:|Version:)/;

/**
 * What kind of credential this line holds, or null. The value itself is never returned, so that nobody prints it.
 * A private key is on the lines that follow, so without them, parsers that name its first line would count too.
 */
export function credentialIn(line: string, next = ""): string | null {
  for (const [label, pattern] of ISSUED) {
    const match = pattern.exec(line)?.[0];
    if (!match) continue;
    if (label === "a private key") {
      const after = line.slice(line.indexOf(match) + match.length);
      const real = KEY_MATERIAL.test(after) || (/^\s*(?:\\n)?["'`,+\s]*$/.test(after) && KEY_MATERIAL.test(next));
      return real && !/example|dummy|fake|sample|placeholder/i.test(line) ? label : null;
    }
    if (PLACEHOLDER.test(match) || new Set(match.slice(8)).size < MIN_DIFFERENT_CHARACTERS) continue;
    return label;
  }
  return null;
}
