# @propio-ai/agent-core

Headless Node 22 runtime and numbered session protocol. Import AgentRuntime,
AgentSession, parseSessionCommand and InMemorySessionStore from the package root.
Applications supply providers, tools, authorization, persistence and trace sinks.
Construction performs no application I/O. File stores remain application-owned.

Submit, guide, interrupt and answer approvals through AgentSession.dispatch.
Supply an event log to resume sequence numbering. Snapshot contents and restoring
conversation state remain host-owned. Children inherit scope and authorization
ceilings, own fresh task and schema selections, and return bounded results.

Version 2.0.0 uses exact initial sibling versions. Incompatible changes require a
major. Explicit named module exports support migration; deep imports are unsupported.
Synthetic installed acceptance does not establish independent production maturity.

Compatibility module entries remain supported throughout 2.x and at least twelve
months after the first 2.0.0 publication. Removal requires a subsequent major,
deprecation notice and documented replacement; see the repository migration guide.
