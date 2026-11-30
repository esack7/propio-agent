import { settingsProvenance } from "../config/settingsProvenance.js";
import { DEFAULTS } from "../config/runtimeValues.js";
import { createRuntimeConfigOrigins } from "../config/runtimeConfig.js";

const base = {
  runtime: DEFAULTS,
  runtimeOrigins: createRuntimeConfigOrigins("default"),
  workspace: "/checkout",
  home: "/home/person",
  permissions: { preset: "ask", mode: "ask" as const, rules: [] },
};

describe("managed settings trace provenance", () => {
  test("canonical runtime keys and independent homes/checkouts have identical identities", () => {
    const reordered = Object.fromEntries(
      Object.entries(DEFAULTS).reverse(),
    ) as typeof DEFAULTS;
    expect(
      settingsProvenance({ ...base, runtime: reordered }).settingsFingerprint,
    ).toBe(settingsProvenance(base).settingsFingerprint);
    expect(
      settingsProvenance({ ...base, workspace: "/other", home: "/other-home" })
        .settingsFingerprint,
    ).toBe(settingsProvenance(base).settingsFingerprint);
  });

  test("applied runtime, permission and root changes revise the digest", () => {
    const original = settingsProvenance(base).settingsFingerprint;
    for (const input of [
      { ...base, runtime: { ...DEFAULTS, maxIterations: 9 } },
      {
        ...base,
        permissions: {
          ...base.permissions,
          rules: [
            {
              source: "user" as const,
              effect: "deny" as const,
              rule: "bash(private-command)",
            },
          ],
        },
      },
      { ...base, roots: [] },
    ])
      expect(settingsProvenance(input).settingsFingerprint).not.toBe(original);
  });

  test("new payloads contain no command text, private paths or credential inputs", () => {
    const provenance = settingsProvenance({
      ...base,
      roots: [{ source: "user", skillRoot: "/private/root-sentinel" }],
      permissions: {
        ...base.permissions,
        rules: [
          {
            source: "user",
            effect: "deny",
            rule: "bash(secret-command-sentinel)",
          },
        ],
      },
    });
    expect(JSON.stringify(provenance)).not.toMatch(
      /root-sentinel|secret-command-sentinel/,
    );
    expect(provenance.settingsFingerprint).toMatch(
      /^propio-settings\/v1:sha256:/,
    );
  });
});
