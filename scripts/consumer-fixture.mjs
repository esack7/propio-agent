import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

export function createConsumerFixture(parent) {
  const directory = path.join(parent, "consumer");
  mkdirSync(directory);
  writeFileSync(
    path.join(directory, "package.json"),
    JSON.stringify({ private: true, type: "module" }),
  );
  return directory;
}
