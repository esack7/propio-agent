# Bedrock-free provider adoption

The agent pins `@propio-ai/providers` to registry version **0.9.0** in both
`package.json` and `npm-shrinkwrap.json`.

- Producer commit: `ed8304c88311d4b77bd27abae4a586d3de56c7da`
- Registry tarball: `https://registry.npmjs.org/@propio-ai/providers/-/providers-0.9.0.tgz`
- Registry integrity: `sha512-2GiNkgh1tZKOtnrsSSooFVU49iu7Mj7Yn8q97MQ4/r1kiy/xrBXipZMunKBKny7dlNEy3yMcZ9EqFueHaV74Ig==`
- Release workflow: <https://github.com/esack7/propio-providers/actions/runs/46342673942>
- Registry verification receipt in the spec: `evidence/bedrock-removal-release/registry.json`

The producer source manifest retains version `0.1.4` under the existing release
convention. Candidate compatibility must use that exact producer source; published
compatibility must install registry version `0.9.0`. Historical live receipts
remain at their original pins and do not certify this removal candidate. No new
live calls, AWS operations, or agent publication are part of this adoption.
