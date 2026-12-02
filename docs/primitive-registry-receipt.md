# Public registry acceptance

Both registry-receipt criteria default to the immutable evidence committed in
[the 2.0.0 release inventory](releases/primitive-packages-2.0.0/release-manifest.json).
Optional `PRIMITIVE_RELEASE_MANIFEST`, `PRIMITIVE_RELEASE_RECEIPT` and
`PRIMITIVE_RELEASE_WORKFLOW` overrides support explicit alternate inputs.
The [final receipt](releases/primitive-packages-2.0.0/registry-receipt.json) and
[successful workflow](releases/primitive-packages-2.0.0/release-workflow.json)
record release 46910912107. The retained annotated tag proves v2.0.0 targets the
approved source. `final-tags.json` records delivery-time latest promotion; future
releases may move latest without invalidating this exact-version receipt.

The verifier requires the completed tagged release and all nine exact artifact
receipts, downloads public metadata and tarballs, compares SHA-256 and SHA-512,
and repeats clean registry-only production installs with npm 10.9.9. npm's
signature/provenance verification runs in each consumer using separately installed
npm 11.21.3 tooling; npm 10.9.9 remains the installer for reproducible dependency
and shrinkwrap comparisons. Signature audit failures remain fatal. The server runs in
ordinary and linked layouts with isolated type and browser tooling; CLI closure
comparison includes applicable optional dependencies. Run browser acceptance on
Ubuntu 24.04. See [migration guidance](primitive-packages-migration.md).

For the first 2.0.0 publication, artifact source is
be61edae23de48601fc865a8d3d3b9090f320f01. The eight new primitives were signed by
bootstrap controller e2c6997a825d26d0a9162f0db5acb80f876f9f3a in workflow
46902825465, retaining the original source as a separate resolved dependency.
That controller did not rebuild package code. The CLI uses main release
provenance. Preserve both identities and the bootstrap verification evidence.
The one-time bootstrap machinery remains for reproducibility of those attestations.
Independent production adoption remains pending per primitive; synthetic registry
acceptance establishes installation and behavior only.

The committed per-package publication records and public attestations preserve
artifact digests, source and controller revisions, and upload workflow URLs.
The CLI upload run 46909369517 failed during immediate registry confirmation;
its accepted immutable package was reused by successful final acceptance and
promotion run 46910912107. Upload-run success is therefore not a prerequisite.
Live verification fetches public attestations and uses npm 11.21.3's Sigstore
verifier in disposable tooling with strict issuer, SAN and controller checks.
Signed subjects must match approved SHA-512 bytes and the approved source.

| Packages | Boundary / install evidence | Independent production consumers |
| --- | --- | --- |
| policy, skills, trace, context, tools, tools-local, mcp, agent-core, agent | Versioned manifest, final registry acceptance, per-package publication and cryptographic verification reports in the release inventory | CLI composition where applicable; external production adoption remains pending per primitive |

Synthetic browser/server acceptance does not establish Phase 15 production use;
skills and tools-local still need their own second production consumer.
