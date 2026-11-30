import * as fs from "node:fs";
import * as path from "node:path";
import {
  ConfigurationError,
  resolveProjectConfig,
  type ConfigurationInputs,
  type SettingsSource,
} from "./projectConfig.js";

interface SourceOptions {
  readonly workspace: string;
  readonly home: string;
  readonly userSettingsPath?: string;
  /** Explicit opt-in only; CLI discovery is intentionally inactive. */
  readonly projectSettingsPath?: string;
}
function readSettings(filePath: string): SettingsSource {
  try {
    fs.lstatSync(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      return { source: filePath, data: {} };
    throw new ConfigurationError(filePath, "/", "cannot read settings");
  }
  let text: string;
  try {
    text = fs.readFileSync(filePath, "utf8");
  } catch {
    throw new ConfigurationError(filePath, "/", "cannot read settings");
  }
  try {
    return { source: filePath, data: JSON.parse(text) as unknown };
  } catch {
    throw new ConfigurationError(filePath, "/", "malformed JSON");
  }
}

/** Read only explicitly selected files. Relative source paths are anchored once. */
export function loadConfigurationSources(
  options: SourceOptions,
): ConfigurationInputs {
  const workspace = path.resolve(options.workspace);
  const home = path.resolve(options.home);
  return {
    workspace,
    home,
    user:
      options.userSettingsPath === undefined
        ? undefined
        : readSettings(path.resolve(workspace, options.userSettingsPath)),
    project:
      options.projectSettingsPath === undefined
        ? undefined
        : readSettings(path.resolve(workspace, options.projectSettingsPath)),
  };
}
function skillRoots(
  scope: "project" | "user",
  roots: readonly string[] | undefined,
  input: ConfigurationInputs,
) {
  const base = scope === "project" ? input.workspace : input.home;
  const source =
    input[scope]?.source ?? path.join(base, ".propio", "settings.json");
  return (roots ?? [path.join(base, ".propio", "skills")]).map(
    (entry, index) => {
      const field = `/skills/roots/${index}`;
      const expanded =
        entry === "~"
          ? input.home
          : entry.startsWith("~/")
            ? path.join(input.home, entry.slice(2))
            : entry;
      const root = path.resolve(path.dirname(source), expanded);
      let canonical: string;
      try {
        canonical = fs.realpathSync(root);
        if (!fs.statSync(canonical).isDirectory()) throw new Error();
      } catch {
        if (roots !== undefined)
          throw new ConfigurationError(
            source,
            field,
            "explicit skill root must be an accessible directory",
          );
        return {
          source: scope,
          skillRoot: root,
          origin: { scope, source, field },
          explicit: false,
        };
      }
      if (scope === "project" && roots !== undefined) {
        const relative = path.relative(
          fs.realpathSync(input.workspace),
          canonical,
        );
        if (
          relative === ".." ||
          relative.startsWith(".." + path.sep) ||
          path.isAbsolute(relative)
        )
          throw new ConfigurationError(
            source,
            field,
            "project skill root must remain inside workspace",
          );
      }
      return {
        source: scope,
        skillRoot: canonical,
        origin: { scope, source, field },
        explicit: roots !== undefined,
      };
    },
  );
}
/** Validate roots before a consumer can activate the snapshot. */
export function loadConfigurationSnapshot(
  options: SourceOptions &
    Pick<ConfigurationInputs, "environment" | "cli" | "application">,
) {
  const input = {
    ...loadConfigurationSources(options),
    environment: options.environment,
    cli: options.cli,
    application: options.application,
  };
  const snapshot = resolveProjectConfig(input);
  const roots = [
    ...skillRoots("project", snapshot.skills.project, input),
    ...skillRoots("user", snapshot.skills.user, input),
  ];
  const unique = roots.filter(
    (root, index) =>
      !roots
        .slice(index + 1)
        .some((other) => other.skillRoot === root.skillRoot),
  );
  return Object.freeze({
    ...snapshot,
    skillRoots: Object.freeze(
      unique.map((root) =>
        Object.freeze({ ...root, origin: Object.freeze(root.origin) }),
      ),
    ),
  });
}
