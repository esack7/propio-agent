import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

it.each(["meta", "openai"])(
  "saves, reopens and continues exact ordered %s replay through the compiled CLI",
  (route) => {
    const temporary = mkdtempSync(path.join(tmpdir(), "replay-entry-"));
    const fixture = path.join(temporary, "replay.mjs");
    // macOS temporary directories can likewise reach the fixture through an
    // alias (/var versus /private/var). Direct execution must still emit JSON.
    symlinkSync(
      path.resolve("scripts/fixtures/session-efficiency-replay.mjs"),
      fixture,
    );
    try {
      const result = execFileSync(
        process.execPath,
        [
          fixture,
          path.resolve("dist/index.js"),
          process.env.PROPIO_LEGACY_PROVIDER === "1" ? "legacy" : "compact",
          route,
        ],
        { encoding: "utf8", timeout: 180000 },
      );
      expect(JSON.parse(result)).toMatchObject({
        saveReloadContinue: "passed",
        orderedReplay: "exact",
      });
    } finally {
      rmSync(temporary, { recursive: true, force: true });
    }
  },
  180000,
);
