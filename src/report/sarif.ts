import type { ApprovedFinding, Severity } from "../contracts.ts";
import { redactSecrets, revealInvisible } from "../security/text.ts";
import { ENGINE_VERSION } from "../version.ts";

const LEVEL: Record<Severity, "error" | "warning" | "note"> = {
  critical: "error",
  high: "error",
  medium: "warning",
  low: "note",
};
/** GitHub sorts security results by this number. */
const SECURITY_SEVERITY: Record<Severity, string> = { critical: "9.5", high: "8.0", medium: "5.5", low: "2.0" };

const clean = (text: string): string => redactSecrets(revealInvisible(text)).slice(0, 2000);

/** SARIF 2.1.0 for code scanning. Verified findings only, without source code. */
export function toSarif(findings: ApprovedFinding[], headSha: string): object {
  const ruleOf = (f: ApprovedFinding): string => (f.origin === "llm" ? `deep-review/${f.category}` : f.origin);
  const rules = new Map<string, object>();
  for (const f of findings) {
    const id = ruleOf(f);
    const security = f.category === "security";
    rules.set(id, {
      id,
      shortDescription: { text: f.origin === "llm" ? `Verified ${f.category.replace("-", " ")} defect` : f.title },
      properties: {
        tags: [f.category],
        precision: "high",
        ...(security ? { "security-severity": SECURITY_SEVERITY[f.finalSeverity] } : {}),
      },
    });
  }
  const ids = [...rules.keys()];
  return {
    $schema: "https://json.schemastore.org/sarif-2.1.0.json",
    version: "2.1.0",
    runs: [
      {
        tool: {
          driver: {
            name: "Deep Review",
            semanticVersion: ENGINE_VERSION,
            informationUri: "https://github.com/dipjyotimetia/deep-review",
            rules: [...rules.values()],
          },
        },
        automationDetails: { id: "deep-review/" },
        properties: { revision: headSha },
        results: findings.map((f) => ({
          ruleId: ruleOf(f),
          ruleIndex: ids.indexOf(ruleOf(f)),
          level: LEVEL[f.finalSeverity],
          message: {
            text: clean(
              `${f.title}\n\n${f.claim}\n\nWhen it happens: ${f.triggerCondition}\nEffect: ${f.impact}\nSuggested fix: ${f.remediation}`,
            ),
          },
          locations: [
            {
              physicalLocation: {
                artifactLocation: { uri: f.anchor.path.split("/").map(encodeURIComponent).join("/") },
                // A removed line has no place in the new version of the file.
                ...(f.anchor.side === "RIGHT" ? { region: { startLine: f.anchor.line } } : {}),
              },
            },
          ],
          partialFingerprints: { "deepReview/v1": f.fingerprint },
          properties: { severity: f.finalSeverity, evidenceLevel: f.evidenceLevel, quality: f.quality },
        })),
      },
    ],
  };
}
