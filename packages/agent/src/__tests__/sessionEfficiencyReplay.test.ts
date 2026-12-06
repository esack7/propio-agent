import { execFileSync } from "node:child_process";
import path from "node:path";

it.each(["meta", "openai"])(
  "saves, reopens and continues exact ordered %s replay through the compiled CLI",
  (route) => {
    const result = execFileSync(
      process.execPath,
      [
        "scripts/fixtures/session-efficiency-replay.mjs",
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
  },
  180000,
);
