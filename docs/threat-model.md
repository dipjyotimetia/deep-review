# Threat model

The job holds an API key and a token that can write to pull requests, and it reads code from people who may be hostile. Everything in a pull request is data: source, paths, comments, title, description, configuration and earlier comments.

| Threat | What prevents it | What is left |
|---|---|---|
| Code execution | Code is read as git objects. No checkout, build, install or hooks. Bun starts in the action's directory and ignores `.env` | Bugs in git or the WebAssembly parsers |
| Prompt injection | Models have no tools. Source is wrapped in markers with a random part, and lookalikes are broken up. Invented findings still need real evidence and a judge | Hidden instructions could suppress a finding. Deterministic rules and the second discovery pass make that harder, not impossible |
| Pull request changes the reviewer | Configuration and conventions come from the target branch. `pull_request_target` runs the target branch's workflow | A maintainer merges a bad configuration |
| Secrets in prompts | Known formats and assigned credentials are redacted before a request | Formats that the patterns do not know |
| Key exposure | Keys are masked, not logged, not in the report. The git token is passed through the environment and not on a command line | |
| Cost attacks | Fork label, budget per review, call limit, time limit, concurrency group | An approved fork can use the budget again with every push |
| Malicious Markdown | HTML, links, images, mentions, issue references and commands are removed from model text | |
| Forged state | Hidden markers only count in comments by the bot account | Another workflow that also posts as `github-actions[bot]` is trusted. Use a GitHub App token and `bot-login` to separate them |
| Path traversal, symlinks | Paths are looked up in the git tree. Links and submodules are left out | |
| Hidden files | `.gitattributes` from the pull request is ignored. Files that are too large are listed in the report and make the review partial | |
| Resource exhaustion | Limits for file size, parse time, nodes and output | A very large repository can be slow to fetch |
| Supply chain | Bundled dependencies, lockfile, pinned actions, checksums, SBOM and provenance on releases | Trust in Bun and in `setup-bun` |

Source excerpts are sent to the Anthropic API. Check that this is acceptable for your code before you enable the action.
