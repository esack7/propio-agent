# Workspace release and recovery

The preview uses npm 10.9.9 and final coordinated 2.0.0 manifests, with providers
remaining independently versioned at 0.9.0. The preview dynamically checks the registry CLI baseline source revision (`propioSourceRevision`, falling back to legacy `gitHead`) against its
version tag; a reused bundle retains that preview check. Node 22 is the new minimum.
See [the public API migration table](primitive-packages-migration.md) for replacement
imports and compatibility policy. Each incompatible public API change requires a
major; the first split release uses exact sibling versions.

Run `PRIMITIVE_RELEASE_OUTPUT=/tmp/propio-preview npm run verify:primitive-packages -- release-workflow release`
using npm 10.9.9. The `cli-pins` criterion repeats the same artifact exercise.
The preview contains all nine tarballs and a versioned `release-manifest.json`
recording revision, contents, SHA-256 and npm integrity, dependency order, final
production closure, ordinary CLI installation closure, platform and recovery results.
Source-only export conditions are removed from staged copies, and all retained
targets must exist. The CLI includes a production shrinkwrap with final siblings,
registry URLs and integrity digests. Development source manifests stay unchanged.

The disposable registry accepts candidate writes only in memory and forwards only
reads of third-party packages. Publication stops after three artifacts, retries
matching versions, rejects a digest conflict and restores default tags after an
injected promotion failure. These are dry-publication results, not public receipts.

Inspect and retain the preview before the distinct npm publication decision. The
manual workflow defaults to dry-run. Publish requires the exact current main SHA,
`NPM_PUBLISH_ENABLED=true`, trusted publishing for every package and
`NPM_RELEASE_OWNER` matching the existing package maintainers. New names must be
available to that scope. Publishing and tag changes use npm 11.21.3 on Node
24.10.0; artifact verification retains npm 10.9.9. Configure each trusted
publisher for esack7/propio-agent, release.yml, with both **Allow npm publish**
and **Allow npm dist-tag** selected independently. After reviewing those settings,
the operator sets `NPM_TRUSTED_PUBLISHERS_CONFIRMED=true`. This is an operator
attestation, not an automated OIDC permission test; whoami/access cannot test it.
No permanent dist-tag token is required. See [npm trusted publishing](https://docs.npmjs.com/trusted-publishers/#managing-dist-tags-with-trusted-publishing).

The eight new names have an outstanding external bootstrap prerequisite. This
workflow refuses all uploads while any name is absent. At the distinct release
decision the owner must approve a first-publication authentication plan for the
retained exact tarballs, source SHA and provenance from this preview, then configure
trusted publishers for those names. This implementation does not perform bootstrap,
create placeholders, omit provenance, or authorize account configuration. The
initial nine-package OIDC release is therefore not automatically ready. No public
publication is authorized by running the preview.

On a partial release, retain the manifest and tarballs. Never regenerate a version
already uploaded. Rerun against those exact bytes: existing versions are reused
only if registry integrity matches; a conflict stops the operation. Uploads use
`primitive-staging` in dependency order. Exact-version registry server and CLI
acceptance runs before `latest` promotion. A promotion failure restores existing `latest` targets from the preview's
pre-upload `registryPreflight.packages[].previousTags`, never post-upload tags.
Brand-new npm names acquire `latest` on first publication even with a staging tag,
so they are publicly installable before acceptance. Recovery deliberately leaves
these new names on `latest` (npm may refuse its removal); it does not deprecate or
unpublish them. This limitation is part of the distinct publication decision and
is recorded in the receipt. Inspect
`registry-receipt.json` and resolve any restoration failure before retrying.
Publication cannot be rolled back: restoring tags does not remove versions.
Keep registry-receipt pending until an authorized release and its installed
acceptance evidence have been reviewed.

Recovery uses the retained `workspace-release-<SHA>` artifact, not a regenerated
bundle. Dispatch Release with `bundle_run_id` naming its successful preview run
and `expected_sha` naming that same current main revision. The publisher checks
every tarball digest and repeats exact-version browser, linked, type and CLI
acceptance before promotion. If main advances, publication of the old bundle is
refused: retain its receipts, prepare a new current-main preview, and obtain the
release decision for those bytes. Existing versions can only be reused with
identical integrity; otherwise choose new coordinated versions. Receipts persist
after each upload and before tag promotion. Previously absent latest targets are left as published under the first-publication policy.

The preview records live registry baseline version/gitHead, maintainers, name
availability, collisions and prior tags. Archive readiness does not authorize publication: same-version snapshots and
collisions are recorded without rejecting the archive. The publisher separately
requires the next major or an exact matching retained baseline bundle; conflicting
bytes always fail before uploads. Versions are not bumped on ordinary main commits.
The baseline source revision is checked against its git tag. Every staged package must identify this GitHub monorepo and its
workspace directory for trusted publishing and provenance.

After acceptance and promotion the publisher creates and pushes an annotated
`v<cliVersion>` tag at `manifest.sourceRevision`. Staged manifests retain that
revision as `propioSourceRevision`, so subsequent previews can verify their
registry/tag baseline even when npm publishes a tarball without `gitHead`.
An existing tag must be annotated and target that exact revision; it is never
moved. If tag creation or push fails after promotion, retain the receipt and
rerun the same bundle to finish tagging; matching published bytes are reused.
The workflow requires permission to create release tags. No GitHub Release is
created automatically. Semantic Release configuration and dependencies have been
removed; manifest versions are maintained explicitly.
