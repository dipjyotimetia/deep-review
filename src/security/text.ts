/** Bidirectional controls, zero-width characters and other invisible carriers for hidden instructions. */
const INVISIBLE = /[\u00AD\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u206F\uFEFF\u{E0000}-\u{E007F}]/gu;
// eslint-disable-next-line no-control-regex -- finding them is the point
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;

const SECRETS: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY(?: BLOCK)?-----|$)/g,
  /\bsk-ant-[\w-]{10,}/g,
  /\bsk-(?:proj-)?[A-Za-z0-9_-]{20,}/g,
  /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g,
  /\bgh[pousr]_[A-Za-z0-9]{30,}\b/g,
  /\bgithub_pat_[A-Za-z0-9_]{30,}\b/g,
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g,
  /\b[rs]k_live_[A-Za-z0-9]{16,}/g,
  /\bnpm_[A-Za-z0-9]{36}\b/g,
  /\bglpat-[\w-]{20,}/g,
  /\bhooks\.slack\.com\/services\/[\w/]{20,}/g,
  /\bAIza[0-9A-Za-z_-]{35}\b/g,
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/g,
  /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|redis|amqp):\/\/[^\s:@/]+:[^\s@/]+@/g,
];
const ASSIGNED_SECRET =
  /((?:password|passwd|secret|api_?key|access_?token|auth_?token|private_?key)["']?\s*[:=]\s*["'])([^"'\s]{8,})(["'])/gi;

/** Percent-encoded or not. A stray "%" is no reason to fail. */
export function decoded(text: string): string {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
}

/** Keeps the number of lines, so that line numbers stay right. */
export function redactSecrets(text: string): string {
  let out = text;
  for (const pattern of SECRETS) {
    out = out.replace(pattern, (m) => "[REDACTED]" + "\n".repeat(m.split("\n").length - 1));
  }
  return out.replace(ASSIGNED_SECRET, "$1[REDACTED]$3");
}

/** Makes hidden characters visible to the model and to the person reading the comment. */
export const revealInvisible = (text: string): string => text.replace(INVISIBLE, "\u25A1").replace(CONTROL, "\u25A1");

const escapeProse = (text: string): string =>
  text
    .replace(/`/g, "'")
    .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/!?\[([^\]]*)\]\[[^\]]*\]/g, "$1")
    // What is left could still be a nested link, or define a target for "[x]" anywhere in the document.
    .replace(/\](?=[(:[])/g, "]\u2060")
    .replace(/\b(?:https?|ftp|javascript|data|vbscript):\S+/gi, "[link removed]")
    .replace(/\bwww\.\S+/gi, "[link removed]")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    // A word joiner after @ and # stops GitHub from notifying people or linking issues.
    .replace(/@(?=[A-Za-z0-9])/g, "@\u2060")
    .replace(/#(?=\d)/g, "#\u2060")
    .replace(/\bGH-(?=\d)/gi, "GH\u2060-");

/**
 * Model output is untrusted: source code can steer it. Only plain prose and
 * inline code get through to the comment.
 */
export function safeMarkdown(text: string, maxLength = 1200): string {
  let out = redactSecrets(revealInvisible(text)).replace(/\r/g, "");
  if (out.length > maxLength) out = `${out.slice(0, maxLength).trimEnd()}…`;
  return (
    out
      // After this, every backtick that is left is one half of a pair on the same line,
      // so GitHub agrees with the split below about what is code.
      .replace(/\\+(?=`)/g, "")
      .replace(/`{2,}|~{3,}/g, "'")
      .split(/(`[^`\n]+`)/)
      .map((part, i) => (i % 2 === 1 ? part : escapeProse(part)))
      .join("")
      // Headings, quotes and commands such as "/merge" only have meaning at the start of a line.
      .replace(/^[ \t]*([#/|=]|---)/gm, "\u2060$1")
      .replace(/\n{3,}/g, "\n\n")
      .trim()
  );
}

export const safeInline = (text: string, maxLength = 160): string =>
  safeMarkdown(text.replace(/\s+/g, " "), maxLength).replace(/[*_]{2,}/g, "");

/** For the inside of a diagram, where quotes, brackets and semicolons are syntax. */
export const safeLabel = (text: string): string =>
  redactSecrets(revealInvisible(text))
    .replace(/[^\p{L}\p{N} ._/$-]+/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 60)
    .trim();

/** A path is the author's choice of characters, so it cannot be trusted inside Markdown either. */
export const safeCode = (text: string): string =>
  `\`${revealInvisible(text)
    .replace(/[`\n\r<>]/g, "\u25A1")
    .slice(0, 300)}\``;
