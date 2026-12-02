# Public registry acceptance

Run both registry-receipt criteria with `PRIMITIVE_RELEASE_MANIFEST`,
`PRIMITIVE_RELEASE_RECEIPT` and `PRIMITIVE_RELEASE_WORKFLOW` pointing to the
retained release manifest, publisher's final registry-receipt.json and successful
GitHub workflow metadata JSON. Missing evidence fails closed. The runner retains
these inputs and command results with the spec evidence; a dry-run manifest alone
cannot certify publication.

The verifier requires the completed tagged release and all nine exact artifact
receipts, downloads public metadata and tarballs, compares SHA-256 and SHA-512,
and repeats clean registry-only production installs with npm 10.9.9. npm's
signature/provenance verification runs in each consumer. The server runs in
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
