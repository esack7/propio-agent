# Integrated candidate consumers

The runner builds the checkout and invokes `npm run verify:primitive-packages --
consumer-install CRITERION`, where CRITERION is consumer, headless, workspace,
boundary or isolation. The browser criterion requires Ubuntu 24.04; CI runs Node
22 and 24 with npm 10.9.9. Browser tooling has its own lockfile, Playwright Core
1.51.1 and matching Chromium revision 1161. It is installed independently of the
producer and the production consumer. Browser system dependencies are installed
by CI before the verifier runs.

The browser fixture preserves the Phase 5 spike's observable echo workflow while
replacing the spike's stdio child with remote Streamable HTTP MCP. Two concurrent
owners deny then approve calls; denial dispatches zero calls, approval dispatches
one per owner. Foreign approval answers fail. The fixture verifies contiguous
numbered events, separate answers and conversation histories. This synthetic
fixture establishes installability and behavior, not production adoption.

Each acceptance uses independently packed sibling candidates in ordinary and
linked production installs, default optional dependencies, and a fresh npm cache.
The linked consumer proves undeclared AJV imports fail. Runtime/type public
entries and unsupported deep imports are checked separately. Type tooling lives
outside production resolution; declarations compile with NodeNext without
skipLibCheck. The complete server closure rejects CLI, local tools, shell and
terminal packages. The runtime's installed regression suites retain real child
permission ceilings, late revocation, bounded results and trace lineage; MCP
OAuth, cancellation, discovery and result suites run in both layouts.

The fixed graph in scripts/package-boundaries.mjs comes from design.md. It checks
source (including type-only and dynamic imports), emitted JS, declarations,
manifests and the vendored protocol closure. It does not derive permission from
existing manifests. Import traps permit only module byte reads attributable to
Node's module loader; construction traps permit no application I/O. They cover
sync, callback and promise filesystem operations, process launch, fetch and
HTTP/HTTPS/net. Path-scoped skill activation uses listModelInvocable after touches.

Set PRIMITIVE_CONSUMER_OUTPUT to preserve exact tarballs, per-layout locks and
receipts recording reviewed revision (GITHUB_SHA or PRIMITIVE_REVISION), whole
package source digests, packed integrity and installed dependency paths. Keep
these integrated receipts separate from the immutable accepted custom-client
history in evidence/mcp-custom-fc70f0c. No registry publication is certified.

npm 10 lockfiles can omit optional-package `libc` constraints even when the
published artifact declares them. Before checking physical production artifacts,
the verifier uses the pinned npm to pack locked optional artifacts with scripts
disabled in temporary staging outside the consumer. It verifies the tarball against
the lock's integrity and checks the manifest name/version before supplementing
missing OS, CPU or libc constraints. Receipts retain the locked URL, identity,
integrity and verified constraints in `supplementalPlatformMetadata`. Compatible
optional packages must still be physically installed; missing artifacts, download
failures and integrity or identity mismatches fail verification. No package-name
suffix is used to determine compatibility.
