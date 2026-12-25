import reproducePrompt from "../../prompts/reproduce.md" with { type: "text" };
import type { Config } from "../config/schema.ts";
import { ReproductionSchema, SEVERITY_RANK, type ApprovedFinding, type Evidence } from "../contracts.ts";
import type { ModelGateway } from "../models/gateway.ts";
import { roleSettings } from "../models/provider.ts";
import type { EvidenceRenderer } from "../reviewers/prompt.ts";
import { untrusted } from "../reviewers/prompt.ts";
import { MAX_TEST_CHARS, type Plan } from "./contracts.ts";

/** Asks for tests that show the worst findings. Nothing runs here: this job holds the credentials. */
export async function writeTests(
  findings: ApprovedFinding[],
  evidenceOf: (f: ApprovedFinding) => Evidence[],
  gateway: ModelGateway,
  renderer: EvidenceRenderer,
  config: Config,
  tests: Plan["tests"],
): Promise<void> {
  const { enabled, command, ...settings } = config.reproduction;
  if (!enabled) return;
  const worst = findings
    .filter((f) => SEVERITY_RANK[f.finalSeverity] >= SEVERITY_RANK.high)
    .slice(0, settings["max-findings"]);
  for (const f of worst) {
    const path = settings["test-path"].replaceAll("{id}", f.fingerprint.slice(0, 8));
    const evidence = evidenceOf(f);
    const reply = await gateway.call(
      {
        task: "reproduce",
        ...roleSettings(config.models.judge),
        system: reproducePrompt,
        cacheSystem: false,
        user: `The test file is ${path}. It runs with: ${command.join(" ")}\n\n${untrusted(`Defect: ${f.title}\nClaim: ${f.claim}\nTrigger: ${f.triggerCondition}\nEffect: ${f.impact}\n\n${renderer.render(evidence)}`)}`,
        schema: ReproductionSchema,
      },
      "judgement",
    );
    if (reply.possible && reply.test_code.trim() && reply.test_code.length <= MAX_TEST_CHARS)
      tests.push({ fingerprint: f.fingerprint, path, content: reply.test_code });
  }
}
