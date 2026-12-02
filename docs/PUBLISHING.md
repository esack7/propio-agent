# Publishing

[Workspace release and recovery](workspace-release.md) is the operator procedure
for previews, authorization, exact-byte publication, acceptance, tag promotion and
recovery. Main-build archives the verified manifest bundle; publication is a
separate manual Release workflow action.

Semantic Release is obsolete and is no longer invoked. Versions come from the
coordinated workspace manifests and are checked against the actual registry/tag
baseline. No GitHub Release is created automatically.
