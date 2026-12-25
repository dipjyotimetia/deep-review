# Threat model

The job holds an API key and a token that can write to pull requests, and it reads code from people who may be hostile. Everything in a pull request is data: source, paths, comments, title, description, configuration and earlier comments.

| Threat | What prevents it | What is left |
|---|---|---|
| Code execution | In the review job, code is read as git objects. No checkout, build, install or hooks. The type checker reads code but never runs it, in a process without credentials. Bun starts in the action's directory and ignores `.env` | Bugs in git or the WebAssembly parsers |
| Prompt injection | Models have no tools. Source is wrapped in markers with a random part, and lookalikes are broken up. Invented findings still need real evidence and a judge | Hidden instructions could suppress a finding. Deterministic rules and the second discovery pass make that harder, not impossible |
| Pull request changes the reviewer | Configuration and conventions come from the target branch. `pull_request_target` runs the target branch's workflow | A maintainer merges a bad configuration |
| Secrets in prompts | Known formats and assigned credentials are redacted before a request | Formats that the patterns do not know |
| Agent tools of a subscription's command | All tools are turned off, the environment holds only that command's sign-in, and it starts in an empty directory. A reply that used a tool is dropped | A new version of the command could add a tool. Pin the version you install |
| Key exposure | Keys are masked, not logged, not in the report. The git token is passed through the environment and not on a command line | |
| Code hidden behind a "generated" marker | The marker only counts when the target branch has it. New files and migrations are always reviewed | A file that is marked on the target branch can be edited by hand without a review |
| Replies that talk a finding away | Only owners, members and collaborators count, and no bots. A reason has to be proven by code that the judge cites | Somebody with access can close a finding, as they can by resolving the thread |
| Cost attacks | Fork label, budget per review, call limit, time limit, concurrency group | An approved fork can use the budget again with every push |
| Malicious Markdown | HTML, links, images, mentions, issue references and commands are removed from model text | |
| Forged state | Hidden markers only count in comments by the bot account | Another workflow that also posts as `github-actions[bot]` is trusted. Use a GitHub App token and `bot-login` to separate them |
| Path traversal, symlinks | Paths are looked up in the git tree. Links and submodules are left out | |
| Hidden files | `.gitattributes` from the pull request is ignored. Files that are too large are listed in the report and make the review partial | |
| Forged linter or test results | SARIF from other jobs is limited in size and only gives the judge something to check. Test results are tied to the plan and the commits, and can only confirm a published finding | Code in the sandbox can make its own test fail, and so fake a confirmation |
| Sandbox escape | The reproduce job is separate, has no secrets and cannot write. The container has no network, capabilities, writable disk or root user | A container shares the kernel with its host. Use throwaway runners and never a self-hosted one |
| Resource exhaustion | Limits for file size, parse time, nodes and output | A very large repository can be slow to fetch |
| Supply chain | Bundled dependencies, lockfile, pinned actions, checksums, SBOM and provenance on releases | Trust in Bun and in `setup-bun` |

Source excerpts are sent to every provider that is named in the configuration or that the action has a key for, and with a subscription to the service behind it. Check that this is acceptable for your code before you enable the action.
