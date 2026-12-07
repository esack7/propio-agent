# Synthetic large-history CLI control

Build first, then run `npm run test:large-history-acceptance`. The runner owns full repository checks. This command includes the existing reader, discovery, external permission/argument controls and original session-summary two-path 3/3 gate.

The workload uses the built CLI, released provider adapter and an in-memory captured Responses transport. A PTY helper answers one real session directory approval. Python is used only as the terminal driver; model calls are restricted to `read_session` and any Bash/Python tool fallback fails the journal assertion. All homes, credentials and history are disposable synthetic fixtures. Unexpected fetches fail closed.

The tree has 620 small-header rollouts. The target is chosen after observing directory iteration order, at its last position, under a noncanonical filename. Unrelated old huge and corrupt records remain present. The matching rollout exceeds 17 MiB, with a 30k user message, distinct turns with duplicate UTF8 text, injected instructions, oversized reasoning crossing two scan budgets, a malformed complete record and a late authoritative final without a trailing newline. The final evidence includes a fresh random nonce. The transport must find that nonce in correlated real tool results before emitting its scripted completed-seven-slice answer with PRs #158–#164.

Calls follow actual discovery/file cursors or returned validated file targets, require bounded monotonic source progress, valid JSON below the ordinary 12k inline cap and linear read accounting, and finish within 12 calls at default bounds. Malformed, foreign-session and source-edit cursor controls require model-visible invalid_cursor and failed journal status. Focused suites additionally cover split UTF8/scan boundaries, rotation, changed links, cancellation, ambiguity, refusals and permission revocation. Projection tests cover Codex and Propio aggregate pages plus complete long candidate paths across discovery pages.

Output identifies the fixture bytes and built CLI entry by SHA-256 and reports observed calls, read bytes and approvals. Random evidence changes the fixture digest each run; fixtureVersion pins its construction. Source identity is supplied by the runner's commit-bound receipt. Token/cache metrics and live efficiency are unavailable: this is a deterministic transport/quality control, with no paid inference, private history, or new provider release.

To reconstruct the exact rollout body, set `LARGE_HISTORY_SEED` to the reported
32-hex `fixtureSeed` and use the reported workload revision. Directory traversal
order is observed afresh on each host; the target remains last in that order.
