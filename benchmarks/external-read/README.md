# External read acceptance

Build first, then run `npm run test:external-read-acceptance`. Requires Node 22+,
Python 3 with POSIX `pty`, the optional native session lock dependency, and the
normal local read executables. The runner owns repository-wide checks.

The workload launches the **built CLI** in a real pseudoterminal with a new home,
two unrelated workspaces and external synthetic files. It answers the displayed
approval questions through terminal keys. The fixed Responses endpoint is
intercepted in-process; unexpected fetch destinations fail. Credentials are
synthetic and no inference service is contacted. Ambient credentials, settings,
histories and Node options are excluded from the child environment.

The transport captures actual emitted schemas and sends nullable and filled
optional arguments through the released provider. Before supplying the next
scripted response it requires a correlated function result containing the expected
source content or error. Denial controls also forbid the synthetic evidence marker.
The harness independently checks each terminal journal status and approval count.
A scripted final answer alone cannot pass. Temporary homes, transcripts and request
captures are deleted on completion, including assertion failures.

Terminal scenarios cover once, session and workspace-bound remembered exact-file
and directory-subtree grants, wildcard-character filenames, new-session expiry,
sibling rejection, another workspace, history/read/native Bash reuse, explicit
ask/deny precedence, multi-operand denial, conflicting Bash controls, malformed
cursors and absent history followed by a valid retry. There is no
`codexSessionRoots` setting. The only history parser used is Codex; unrelated
Claude/Gemini-style logs are ordinary text reads.

The npm command also runs the existing external-path policy, external-read
routing and tool-contract controls. These cover direct grep/find/ls, revocation,
restore, changed links, child ceilings and sandbox boundaries at their owning
layers; they are not claimed as Docker or terminal end-to-end observations.
The existing outcome runner gate is retained without changing its two-path 3/3
requirements or fact rubric for seven completed slices and PRs #158–#164.

Each terminal scenario prints a JSON receipt labelled `scripted`, including tool
and request counts. Token/cache counters are unavailable because this transport
does not invent usage. These controls establish execution, policy and grading
behavior; they provide no live answer-quality, latency or cache-efficiency verdict.
The existing outcomes runner/report remains the comparison tool for quality,
calls, failures, latency, approval wait and metric completeness.

## Bounded live validation

Keep live evidence separate from automated controls. For the separately authorized
ChatGPT-plan smoke, create a fresh home/workspace and synthetic external rollout
and log files with the same seven-slice outcome. Use the explicit selected plan
account, disable retries (`--max-retries 0`), and limit the entire smoke to at most
four inference requests. Ask for one outside-workspace read, answer the displayed
scope question, and inspect the next request's tool result and terminal journal.
Stop at the bound even after failure; retain failures and missing usage as such.
Never point this smoke at private Codex, Claude or Gemini histories. Do not use
API billing fallback. This is a flow smoke, not the matched live quality comparison
described in the outcomes benchmark. Automated acceptance performs no live smoke
and claims no unavailable live quality evidence.
