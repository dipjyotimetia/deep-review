# Architecture

> A model proposes a finding. Evidence establishes its validity. An independent judge challenges it. A deterministic policy decides whether it deserves a comment.

The pipeline is a fixed sequence of bounded steps in [`src/orchestrator/pipeline.ts`](../src/orchestrator/pipeline.ts). Models have no tools. They cannot run commands, fetch anything or start other calls. They receive text and return JSON that is validated against a schema.

## Modules

| Directory | Responsibility |
|---|---|
| `orchestrator` | The order of stages, review status, incremental reviews |
| `git` | Reads commits as objects. Nothing is checked out, except in the sandbox job |
| `diff` | Parses the diff, turns quoted lines into comment positions |
| `analysis` | Languages, symbols, change units, risk, static rules, type checking |
| `retrieval` | Finds and ranks context |
| `evidence` | Issues evidence IDs, verifies findings structurally |
| `reviewers` | Packages, passes, prompts, domain rule packs |
| `judge` | Challenges, judgement, second opinion |
| `ranking`, `policy` | Duplicates, score, gates, limits, questions, the verdict on the merge |
| `budget`, `models` | Reservations, prices, provider adapters |
| `github` | API client, comments, hidden state, reconciliation |
| `walkthrough` | Explains larger changes in the Artifacts tab |
| `security` | Redaction, sanitising of untrusted text |
| `report`, `telemetry` | JSON report, SARIF in and out, OTLP export |
| `reproduce` | Writes tests, runs them in a sandbox, confirms the result |
| `evals` | Datasets, importers, experiments, scripted provider |

## Invariants

1. `spent + reserved <= limit` whenever a request is granted. No reservation, no request.
2. A finding without a judgement is never published. The exception is a static rule marked `proof`, where the match itself is the defect. Rules that use types and results of other linters are never proof. A serious finding that the judges did not settle is published as a question that says so, never as a fact. The walkthrough is not judged, so it is told to report no defects and says that nobody verified it.
3. Models name evidence by ID and quote source lines. Paths, line numbers and commits come from our own data.
4. Configuration and conventions come from the target branch.
5. A review that did not cover everything says so. The next run builds on the units that were finished, and on nothing else.
6. A serious finding is only dropped or closed for good when a second model agrees or a person says so. When that was not possible, a person is asked. Only `verification.second-look: false`, as in the `economy` profile, turns this off.
7. The gate fails closed: no review, half a review or an open critical finding is never a green check.
8. The report and the logs contain locations and decisions, never source code or prompts.

## Decisions

**Bun and TypeScript.** Using the action installs nothing and runs no package scripts, because the bundle in `dist/` is part of every release. It is not on `main`, where it made each change megabytes larger and could differ from the source. When a commit on `main` is tagged, the release workflow builds it, attests where it came from and moves the tag to a commit that adds it. That happens before the release is published, because after that the tag is locked. So only release tags can be used as an action, and this repository's own review builds the bundle from `main` first.

**Git objects instead of the files API.** The API stops at 3,000 files and cuts off long patches. A shallow bare fetch has neither limit. The cost is that very large repositories take longer to fetch.

**Symbol lookup on demand.** An in-memory word index, built from one bulk read of the commit, says which lines use an identifier, and only the files that match are parsed. Large changes ask for thousands of names, and one `git grep` for each took minutes. The index holds at most 32 MB of source, closest to the change first, so context from the far side of a very large repository can be missing. A symbol is only reported as absent after `git grep` has searched everything. Syntax does not prove a call graph, so results are context for the judge and not facts.

**Local variables are not context.** A `const app` in another test's callback says nothing about this one. Leaving them out, showing at most three definitions of one name and counting headers and line numbers cut the prompts for one replayed change to a large test file from 28,000 to 9,000 tokens.

**Relevance.** `0.35 symbol + 0.25 dependency + 0.20 BM25 + 0.15 test + 0.05 proximity`. These are starting values.

**Quality.** `0.30 evidence + 0.25 correctness + 0.20 impact + 0.15 regression + 0.10 actionability`, applied after the mandatory gates. Low severity cannot reach the default minimum of 85.

**Silence is wrong for something critical.** Requiring two judges to agree keeps false alarms away, but it also meant that one wrong "no" deleted a real hole without a trace. In [ten runs over the same candidates](https://arxiv.org/abs/2609.05335), nearly every finding that was missing from a run had been proposed and then turned down by the verifying model. So a finding that is critical, or a security finding that is high, gets a second look before it is dropped, and what stays open is shown to a person, marked as unconfirmed and with the reason for the doubt. "Serious" is limited to these two, because questions about everything would soon be ignored. They are capped, never enter the SARIF file, and count for the gate.

**The gate belongs in the action.** An incomplete review used to end with a green check, and on this repository a review that covered 40 of 103 files did. The verdict is worked out from the comments as they are on GitHub after publishing, so it includes earlier findings, and running the same commit again gives the same answer. A summary comment alone cannot stop anybody.

**The strong model reads everything that ships.** Small models find [far fewer of the defects that later had to be fixed](https://arxiv.org/abs/2610.13668) than large ones, and no keyword gives away a check that is missing. Reading every package twice with its context would have cost four times as much, so outside of high-risk code the strong model gets the changes alone, many to a call. That costs about 60% more on a typical change. The extra reading is done with what is left: when it fails, the review is as complete as before.

**The strong reader is not told what the author says.** A title like "safe refactoring" makes models [miss defects that they find without it](https://arxiv.org/abs/2603.18740). The small model still gets the description, because intent helps to spot what does not match it.

**Retries belong to us.** The SDK's own retries are turned off, because a retry it does not report is money that cannot be accounted for. A 429 or 529 returns the reservation and is tried up to six times, because giving up leaves code unread. A timeout or another 5xx keeps it.

**The last request takes what is left.** Requests reserve their worst case, so near the end of a budget a request is often refused although its real cost would fit. That request is usually the second opinion on a critical finding, and without it the finding is dropped. A request may therefore run with a lower output limit, down to half. The reservation is still the worst case of what is actually sent. A reply that is cut off gets one more try with twice the limit.

**Output limits include thinking.** `max-output-tokens` covers the model's reasoning too, so the defaults are higher than the JSON needs. Only used tokens are billed, but the full limit is reserved while a request runs.

**More money brings more calls.** The call limit stops runaway loops, and the money is meant to be the limit that people set. When only `max-cost-usd` was raised, the calls ran out with most of the money left, and a large change stayed half reviewed. Unless `max-model-calls` is written, it now grows in proportion to the budget, up to 500. The time limit stays as it is, because it has to fit into the workflow's own.

**Three sizes of model.** Most calls look for defects, and most of what they find is thrown away, so the small model does that. The strong one decides. The top one is asked last and least often, where a wrong comment or a missed one costs most. Its worst case has to fit into what discovery and judging leave, so it is only chosen from a budget of $2 on, which `balanced` and `deep` have. This is settled before the review and is part of the digest.

**Budgets follow the market.** In December 2026, [GitHub Copilot](https://docs.github.com/en/copilot/reference/copilot-billing/models-and-pricing) reviews cost $0.25, $1.50 and $10 on average at its three levels, and typically up to $1, $5 and $25. [Greptile](https://www.greptile.com/docs/code-review-bot/billing-seats.md) charges $1, $3 or $10, [Qodo](https://www.qodo.ai/pricing/) about $1.55, and [CodeRabbit](https://docs.coderabbit.ai/management/plans) stops its base charge at $5 or $10. The limits for API keys are close to those averages, and the limits for plans are the typical maximum. They are limits, while most reviews need a fraction of them. The earlier ones, from $0.05 to $0.50, left large changes unfinished.

**A plan may use more than a key.** Its usage is not billed, so a small limit only left large changes half reviewed. The larger limit needs a plan behind every role: a cross-vendor judge with an API key would otherwise turn it into a bill.

**No automatic model fallback.** When a model declines a request, that part is reported as not reviewed. Switching to another model silently would change the cost and send code to a model nobody chose.

**The judge reasons first and decides last.** Structured output is written in the order of the schema, so the fields for evidence and reason come before the scores, and the verdict comes last. The judge does not learn who proposed a finding or how severe they thought it was. It sees the repository's conventions, because they can show that something is intended.

**Nothing verified gets lost.** Findings over the comment limit, or with a position that GitHub refuses, are listed in the summary. The next summary replaces it, so their code does not count as finished and is reviewed again.

**A review can be continued.** If anything short of `complete` started over, a change that is too large for the budget would stay too large. So the summary's hidden state lists the units that are finished: every planned pass over them succeeded, every finding in them was judged, and every verified one was posted. A unit is a hash of its path, symbol and changed lines. It is reviewed again when it or something it uses changes. While the next review runs, the summary says that it is about an older commit. A first review that breaks still leaves a summary, so that the next one can go on from it. Other settings, another version or a rebase start over.

**Files that nobody reads are named.** Every changed file is either reviewed or listed in the report with a reason. Those that can carry a change nobody notices come first in the summary.

**Long changes are split.** A unit covers at most 300 lines, because an evidence item shows at most 400 with the lines around them.

**Every change is checked for correctness, security and reliability.** Keywords only add questions. A missing permission check contains no word to recognise it by.

**One pass compares files.** A reviewer only sees one package, so nobody would notice when two of them contradict each other. The pass sees the changes without their context and is told to leave everything else alone.

**Findings about the same code are judged in one call.** Their evidence overlaps and makes up most of the prompt. At most four go together. When there is not enough money for the long answer, the batch is split. The second opinion on a critical finding stays a call of its own, and does not get to see the arguments that the first judge saw.

**The judge asks, our code answers.** It can name a definition, callers, lines, old code or an exact text, and the program reads them from the commits of the review. It is a list of names in a reply and not a tool: nothing runs, excluded files stay excluded, and rounds, requests and tokens are limited. What is not there is reported back, so that the judge does not ask again.

**The same place is not the same defect.** Two findings on one line are only merged by code when their words are alike too. When that is unclear, the judge sees both and decides. Old comments are first moved to where their line is now, so an old line number cannot hide a new defect. A closed or milder comment only covers a serious finding when the words are nearly the same. Otherwise the judge compares them.

**Rejected findings are remembered, people's opinions are not learned.** What the judge turned down is stored for as long as the unit and what it uses stay the same. When people turn down similar findings in several pull requests, the summary suggests a rule, and a person has to add it. A filter that adapts by itself could hide real defects without anyone noticing.

**Generated files.** A file is skipped when its header says that it is generated, but only when the target branch's version says so. Otherwise a pull request could hide code by adding the marker. Migrations are always reviewed.

**Acceptance.** The report counts how many comments were fixed, closed by a person, or got a 👍 or 👎. No model takes part in that, so it is the check on the judge that matters most in production.

**Fingerprints use the source line.** Models word the same problem differently every time. The fingerprint covers category, file, symbol and anchored line, and a similarity check covers the rest.

**What cannot be read is not reviewed.** One zero byte is enough for Git to call a source file binary, and one further down hides it from us while Git shows it as text. Both make the review incomplete. What counts as a comment depends on the language: `*p = 0` writes through a pointer in C, and `#admin = true` sets a private field in JavaScript. When in doubt, a line is code.

**Waiting is what takes time.** Nearly all of a review is spent on model calls. The compiler runs next to them, passes over the same code go together once the first has filled the cache, old comments are checked side by side, and the summary does not wait for the walkthrough.

**Another vendor judges when it can.** Models of one vendor tend to make the same mistakes and to approve of each other. With keys for two vendors, the one that does not propose is the judge, and the second opinion on critical findings comes from a third vendor or the first. The choice depends only on the configuration and on which keys exist. It is made before the review and is part of the configuration digest, so a new key starts reviews over. Giving the action a key is what allows code to go to that vendor.

**One provider per role, chosen in advance.** The router sends a request to the provider that the configuration names for that role, or fails. Cross-vendor judging is a configuration choice and not a fallback.

**Subscriptions run the vendor's own command.** `claude`, `codex` and `copilot` sign in by themselves. We never read, store or forward their credentials and never call an API with them. These commands are agents, so every tool they have is turned off, they start in an empty directory with a minimal environment, and a reply that used a tool anyway is thrown away. They are slower and add their own instructions to each prompt.

**A fix needs evidence too.** An earlier finding is only checked again if the code it depends on changed, and it only counts as fixed when the judge cites the code that shows it. Any doubt leaves the comment open, and a serious one is only closed when the second model says the same. Later reviews are where approvals are won by [arguing instead of fixing](https://arxiv.org/abs/2610.05399). A thread that a person resolved is never touched. A fixed finding that comes back is reported again.

**A person decides, a reason is checked.** "Won't fix" and "false positive" are recognised by fixed patterns at the start of a reply and take effect without a model, just like resolving the thread. Every other reply that gives a reason goes to the judge as untrusted text, together with the code and its callers. Only an answer that cites code can withdraw a finding, so a confident reply alone changes nothing. The answer is written into our own comment and each reply is weighed once. A closed finding still counts as reported, so it does not come back.

**The walkthrough explains and does not judge.** Reviewers of a large change first have to find out what it does, and comments on defects do not help with that. The walkthrough is kept apart from the findings because nothing verifies its prose: it has its own place, it says so, and its prompt rules out defects. The model cites evidence IDs, and a stop without a real place is dropped. Links, lines and the names in the diagram come from our own data. Code decides from the size and spread of the change whether to ask, so small changes cost nothing, and the model can still answer that the diff explains itself. It is written after the findings are published, with what is left of the budget, so they never wait for it, and when it fails the review is just as complete.

**Markdown and not HTML.** Artifacts can be interactive HTML pages. Text that a pull request can steer is much harder to make safe there, and the sanitising for comments already covers Markdown.

**A walkthrough for every reviewed commit.** GitHub shows the artifacts of the current head commit, so an old one disappears after a push. Attaching the old text to the new commit would claim something that nobody checked. The new one covers the whole pull request, also the parts that the review itself did not repeat.

**Type checking without a build.** TypeScript is checked by the compiler's own API in a separate process, with files from git objects and a time limit. Nothing is installed, so types from packages are unknown and the rules stay silent about them. Other languages would need their build, which must not run in this job. Their linters can run elsewhere and hand over SARIF.

**Reproduction only confirms.** The sandbox runs code from the pull request, so its results are untrusted. They can add a note to a finding that already passed every gate, and nothing else.
